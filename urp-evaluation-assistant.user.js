// ==UserScript==
// @name         URP 教学评估助手
// @namespace    https://github.com/abcd666abcd
// @version      0.2.0
// @description  在 URP（清元优软）教务系统里批量填写教学评估。不接管登录，不读取、不保存密码。仅供学习研究，请遵守所在学校的校规。
// @author       Ethen
// @match        http://*/*
// @match        https://*/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * 使用前必读
 * 1. 把上面两行 @match 改成你们学校教务系统的域名（例如 *://jwgl.example.edu.cn/*）。
 *    写成通配是为了通用，但会让脚本在无关网站也注入逻辑，建议改窄。
 * 2. 你自己正常登录教务系统，点进「教学评估」的课程列表页
 *    （地址栏里带 jxpgXsAction.do?oper=listWj 的那个），右下角会出现面板。
 * 3. 点「扫描」，先确认它认出来的课程和老师对不对。
 * 4. 勾上「只填不提交」跑一遍，看日志里打印的题目数、选分合不合理。
 * 5. 都没问题再取消勾选，正式提交。提交那一下留给你自己控制。
 *
 * 本项目只实现「页面内复用你已登录的会话」来填写表单，不破解验证码、不代登录、
 * 不绕过任何身份校验。是否使用、如何使用，请你自行判断并承担相应责任。
 */

(function () {
  'use strict';

  /* ================= 配置区 ================= */

  const CFG = {
    // 接口路径，URP 老系统通用。学校升级过系统的话，这里是第一个要看的地方。
    listApi: 'jxpgXsAction.do?oper=listWj',
    questionApi: 'jxpgXsAction.do',
    submitApi: 'jxpgXsAction.do?oper=wjpg',

    // 'top' 全选最高分 | 'second' 全选次高分 | 'random' 每题七成最高、三成次高
    scoreMode: 'top',

    // true：随机挑一题降一档，避免整份问卷答案完全一样
    variance: true,

    // 总评语（对应 zgpj 字段），留空则不发这个字段
    comment: '无',

    // 每门课之间的间隔（毫秒），太密容易触发风控
    interval: 900
  };

  /* ================= 基础工具 ================= */

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let stopped = false;

  // URP 选项 value 形如 "4_1 / 4_0.8 / 4_0.6 / 4_0.3 / 4_0"：
  // 前缀是题目满分、后缀才是本题权重。选最高分要看后缀，不能看前缀——
  // 同一题所有选项前缀相同，按前缀排会永远拿到第一个。
  function scoreOf(v) {
    const m = String(v).trim().match(/^\d+_([\d.]+)$/);
    return m ? parseFloat(m[1]) : null;
  }

  async function getText(url) {
    const r = await fetch(url, { credentials: 'include' });
    return r.text();
  }

  async function postForm(url, data) {
    const r = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(data).toString()
    });
    return r.text();
  }

  function getAccount() {
    const q = new URL(location.href).searchParams.get('yzxh');
    if (q && /^[0-9A-Za-z]{5,}$/.test(q)) {
      localStorage.setItem('urp_account', q);
      return q;
    }
    const saved = localStorage.getItem('urp_account');
    if (saved) return saved;
    const input = (prompt('请输入学号（只存在本机 localStorage，不会外发）') || '').trim();
    if (input) localStorage.setItem('urp_account', input);
    return input;
  }

  /* ================= 解析：课程列表 =================
   * URP 把「问卷编码#@被评人#@教师#@?#@课程#@评教内容」塞在行内 img 的 name 属性里，
   * 靠 #@ 切分拿参数。
   */

  function parseList(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const items = [];

    doc.querySelectorAll('[name*="#@"]').forEach(el => {
      const parts = (el.getAttribute('name') || '').split('#@');
      if (parts.length < 6) return;

      const tr = el.closest('tr');
      const rowText = tr ? tr.textContent.replace(/\s+/g, ' ').trim() : '';
      // 行内出现独立的「否」= 还没评；出现「是」且没有「否」= 已评
      const isNo = /(^|[\s>])否($|[\s<])/.test(rowText);
      const isYes = /(^|[\s>])是($|[\s<])/.test(rowText);

      items.push({
        wjbm: parts[0].trim(),
        bpr: parts[1].trim(),
        teacher: (parts[2] || '').trim(),
        course: (parts[4] || '').trim(),
        pgnr: parts[5].trim(),
        done: isYes && !isNo
      });
    });

    return items;
  }

  /* ================= 解析：问卷页 =================
   * 题目 ID 是纯数字的 name，选项 value 形如 "4_1"，下划线后是权重。
   */

  function buildSubmission(html, item) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const radios = new Map();
    const extras = [];

    doc.querySelectorAll('input, textarea').forEach(el => {
      const name = el.getAttribute('name') || '';
      if (!/^\d+$/.test(name)) return;

      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();

      // 评语框：记下来，最后统一填 CFG.comment
      if (tag === 'textarea') {
        extras.push({ name, value: CFG.comment });
        return;
      }

      // 选择题：name 是纯数字题目 ID，value 形如 "4_1"，后缀是权重
      if (type === 'radio' || type === 'checkbox') {
        const value = el.getAttribute('value') || '';
        const score = scoreOf(value);
        if (score === null) return;
        if (!radios.has(name)) radios.set(name, []);
        radios.get(name).push({ value, score });
      }
    });

    const fields = {};        // 最终要 POST 的逐题字段
    const detail = [];        // 日志用：每题选了什么分
    const downgradePool = []; // 有降档空间的题（variance 用）

    for (const [name, opts] of radios) {
      opts.sort((a, b) => b.score - a.score); // 权重从高到低

      let pick;
      if (CFG.scoreMode === 'second' && opts.length > 1) {
        pick = opts[1];
      } else if (CFG.scoreMode === 'random') {
        pick = (Math.random() < 0.7 || opts.length < 2) ? opts[0] : opts[1];
      } else {
        pick = opts[0]; // 'top' 及兜底
      }

      fields[name] = pick.value;
      const rec = { name, picked: pick.score, best: opts[0].score, levels: opts.length, idx: opts.indexOf(pick) };
      detail.push(rec);
      if (rec.idx < opts.length - 1) downgradePool.push(rec);
    }

    // variance：随机挑一题降一档，避免几十份问卷答案一模一样
    let downgraded = null;
    if (CFG.variance && downgradePool.length) {
      const victim = downgradePool[Math.floor(Math.random() * downgradePool.length)];
      const opts = radios.get(victim.name);
      const lower = opts[victim.idx + 1];
      fields[victim.name] = lower.value;
      victim.picked = lower.score;
      downgraded = victim.name;
    }

    // 评语框统一填总评语；若与某道选择题重名则跳过，避免覆盖选项值
    let textareas = 0;
    for (const e of extras) {
      if (fields[e.name] !== undefined) continue;
      fields[e.name] = e.value;
      textareas++;
    }

    return { fields, questions: radios.size, textareas, detail, downgraded };
  }

  /* ================= 提交 =================
   * URP 老系统的评估提交：
   * POST jxpgXsAction.do?oper=wjpg
   * body: wjbm / bpr / pgnr / xumanyzg=zg / wjbz / 逐题字段 / zgpj
   */

  function buildSubmitData(item, fields) {
    const data = {
      wjbm: item.wjbm,
      bpr: item.bpr,
      pgnr: item.pgnr,
      xumanyzg: 'zg',
      wjbz: ''
    };
    Object.assign(data, fields);
    if (CFG.comment) data.zgpj = CFG.comment; // 留空则不发总评语字段
    return data;
  }

  function stripTags(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
  }

  /* ================= 流程 ================= */

  let running = false;

  async function scan() {
    const account = getAccount();
    if (!account) {
      log('❌ 没拿到学号（yzxh）。先从列表页地址栏进一次，让它自动记住。');
      return [];
    }
    log('拉取评教列表…');
    const html = await getText(`${CFG.listApi}&yzxh=${encodeURIComponent(account)}`);
    const items = parseList(html);
    const undone = items.filter(i => !i.done);
    log(`共解析到 ${items.length} 门课，其中未评 ${undone.length} 门`);
    undone.forEach(i => log(`· ${i.course}（${i.teacher}）`));
    return undone;
  }

  async function start() {
    if (running) { log('已经在跑了，别连点'); return; }
    running = true;
    stopped = false;
    const dryRun = cbDry.checked;
    const confirmEach = cbConfirm.checked;
    try {
      const undone = await scan();
      if (!undone.length) { log('没有未评课程，收工'); return; }

      let okCount = 0;
      for (const item of undone) {
        if (stopped) { log('⏸ 已手动停止'); break; }

        log(`—— ${item.course}（${item.teacher}）——`);

        // 两段式：先 wjShow 拿问卷页 HTML
        const qHtml = await postForm(CFG.questionApi, {
          wjbm: item.wjbm,
          bpr: item.bpr,
          pgnr: item.pgnr,
          oper: 'wjShow'
        });
        const sub = buildSubmission(qHtml, item);

        if (!sub.questions) {
          log('⚠️ 没解析到任何题目，跳过这门（页面结构可能变了，别硬提交）');
          continue;
        }
        const pickedStr = sub.detail.map(d => d.picked).join(' / ');
        const varStr = sub.downgraded ? `，第 ${sub.downgraded} 题已随机降一档` : '';
        log(`解析 ${sub.questions} 道选择题${sub.textareas ? `、${sub.textareas} 个评语框` : ''}；选分：${pickedStr}${varStr}`);

        if (dryRun) { log('☑ 勾了「只填不提交」，这轮不提交'); continue; }

        if (confirmEach && !window.confirm(`确认提交：${item.course}（${item.teacher}）？`)) {
          log('已跳过（你取消了这门）');
          continue;
        }

        const resp = await postForm(CFG.submitApi, buildSubmitData(item, sub.fields));
        const text = stripTags(resp);
        if (/评估成功|提交成功|成功/.test(text)) {
          okCount++;
          log('✅ 评估成功');
        } else {
          // 提交一律失败多半是新版 URP 的 tokenValue，把这行返回发出来就能补
          log('⚠️ 服务端返回：' + text.slice(0, 150));
        }
        await sleep(CFG.interval);
      }
      log(`跑完了：成功 ${okCount} / ${undone.length} 门`);
    } catch (e) {
      log('❌ 出错：' + ((e && e.message) || e));
    } finally {
      running = false;
    }
  }

  /* ================= 面板 UI ================= */

  let logBox = null;
  let cbDry = null;
  let cbConfirm = null;

  function log(msg) {
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    console.log(`[URP ${t}] ${msg}`);
    if (!logBox) return;
    const line = document.createElement('div');
    line.textContent = `[${t}] ${msg}`;
    logBox.appendChild(line);
    logBox.scrollTop = logBox.scrollHeight;
  }

  function buildPanel() {
    const panel = document.createElement('div');
    panel.id = 'urp-eval-panel';
    panel.style.cssText = [
      'position:fixed', 'right:16px', 'bottom:16px', 'width:320px',
      'background:#fff', 'border:1px solid #d0d7de', 'border-radius:8px',
      'box-shadow:0 4px 16px rgba(0,0,0,.15)', 'padding:10px 12px',
      'font:12px/1.7 Consolas,Menlo,monospace', 'color:#1f2328',
      'z-index:2147483647', 'text-align:left'
    ].join(';');

    const title = document.createElement('div');
    title.textContent = 'URP · 评教助手 v0.2';
    title.style.cssText = 'font-weight:bold;margin-bottom:6px';

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:6px;margin-bottom:6px';
    const mkBtn = (text, fn, bg) => {
      const b = document.createElement('button');
      b.textContent = text;
      b.style.cssText = `flex:1;padding:4px 0;cursor:pointer;border:1px solid #d0d7de;border-radius:4px;background:${bg || '#f6f8fa'};color:#1f2328`;
      b.onclick = fn;
      return b;
    };
    btnRow.append(
      mkBtn('扫描', () => scan().catch(e => log('❌ ' + e.message))),
      mkBtn('开始', start, '#ddfbe4'),
      mkBtn('停', () => { stopped = true; log('收到停止信号，跑完当前这门就停'); }, '#ffebe9')
    );

    cbDry = document.createElement('input');
    cbDry.type = 'checkbox';
    cbDry.checked = true;
    const labDry = document.createElement('label');
    labDry.style.cssText = 'display:block;margin:2px 0;cursor:pointer';
    labDry.append(cbDry, document.createTextNode(' 只填不提交（第一次一定先勾这个试跑）'));

    cbConfirm = document.createElement('input');
    cbConfirm.type = 'checkbox';
    const labConfirm = document.createElement('label');
    labConfirm.style.cssText = 'display:block;margin:2px 0 6px;cursor:pointer';
    labConfirm.append(cbConfirm, document.createTextNode(' 每门提交前弹窗确认'));

    logBox = document.createElement('div');
    logBox.style.cssText = 'max-height:180px;overflow-y:auto;background:#f6f8fa;border:1px solid #eaeef2;border-radius:4px;padding:6px;white-space:pre-wrap;word-break:break-all';

    panel.append(title, btnRow, labDry, labConfirm, logBox);
    document.body.appendChild(panel);
    log('面板已加载。改分数/评语/模式去脚本顶部的 CFG。');
  }

  /* ================= 入口 ================= */

  // 只在教务系统内页（评教相关 URL）显示面板；登录页、首页不注入
  if (/jxpgXsAction\.do/i.test(location.href)) {
    if (!document.getElementById('urp-eval-panel')) {
      buildPanel();
    }
  }
})();
