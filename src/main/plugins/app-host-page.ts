// 声明的应用（mini）在浏览器里的宿主页。
//
// 手机端按 app.json 渲染原生组件；内置浏览器没有那套原生控件，所以这里用一张
// 自带的 HTML 页面把同一份 app.json 画出来。两边共用一份声明与同一套视图协议
// （summary / items / empty / options / hint），插件那边一行都不用改。
//
// 页面完全静态：所有数据都通过 `/a/<id>/call` 取，业务字段一律用 textContent
// 落到 DOM，不拼字符串，因此插件返回什么都不会变成脚本。
import type { AppSpec } from './app-spec'

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 把 spec 塞进页面时保证不会提前闭合 <script>。 */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
}


/** logo 底色：与应用列表、手机端同一套哈希，保证同一个应用到哪都一个颜色。 */
const LOGO_TINTS = ['#3b82f6', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4']

function logoColor(id: string): string {
  let hash = 0
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0
  }
  return LOGO_TINTS[hash % LOGO_TINTS.length] ?? '#3b82f6'
}

/**
 * 顶栏 logo：spec.icon 是图片文件名时用读出来的 data URL，是文字就画字，
 * 都没设就画名字首字。图片走 <img src="data:...">，不引入外部请求。
 */
function appLogoHtml(spec: AppSpec): string {
  const color = logoColor(spec.id)
  if (spec.iconData) {
    return `<span class="logo" data-tint=""><img src="${escapeHtml(spec.iconData)}" alt="" /></span>`
  }
  const glyph = spec.icon ? Array.from(spec.icon).slice(0, 4).join('') : Array.from(spec.title)[0] || '?'
  return `<span class="logo" style="background:${color}1f;color:${color}">${escapeHtml(glyph)}</span>`
}

const HOST_SCRIPT = String.raw`
const spec = window.__PILOT_APP_SPEC__;
const base = location.pathname.replace(/\/+$/, '');
const ticket = new URLSearchParams(location.search).get('t') || '';

async function call(route, method, body) {
  const response = await fetch(base + '/call', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pilot-app-token': ticket },
    body: JSON.stringify({ route: route, method: method || 'POST', body: body || {} }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || ('接口返回 ' + response.status));
  return payload;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** 一行最多几个行内动作：与手机端 mini-app.js 的 MAX_ITEM_ACTIONS 同一个数。 */
const MAX_ITEM_ACTIONS = 3;

/**
 * 视图文案的长度上限：与手机端 normalizeHome 一组数字。
 *
 * 插件返回的超长字符串在手机上会被截到这几个长度，电脑上不截就会把一整行
 * 撑成一个长条（或把金额挤到看不见）——同一份数据两端长得不一样。
 */
const LIMIT = {
  summaryLabel: 40,
  summaryValue: 40,
  itemTitle: 120,
  itemSub: 200,
  itemAmount: 40,
  actionLabel: 20,
  actionConfirm: 120,
  // 详情展开区：一行标签 + 一行值，长文本靠 max-width 折行不靠截断。
  fieldLabel: 20,
  fieldValue: 200,
  // 分组标题（如「2026-12-03」）：与手机端 MAX_GROUP_LENGTH 同值。
  group: 40,
  emptyTitle: 60,
  hint: 200,
};

/** 金额与数量的上限：与手机端 MAX_MONEY_CENTS / MAX_NUMBER 同一个数。 */
const MAX_MONEY_CENTS = 10000000000;
const MAX_NUMBER = 1000000;

/** 行级预填最多几个键：等于一个表单能声明的字段数，与手机端 MAX_PRESETS 同值。 */
const MAX_PRESETS = 10;

/**
 * 预填单值最多多少字符：与手机端 PRESET_TEXT_MAX 同值。
 *
 * 取 400 而不是 64：主诉、诊断这类字段插件本就收 400 字，预填时截到 64 字
 * 就等于「打开编辑框发现后半句没了」，提交后旧值被截短的部分真的丢了。
 */
const PRESET_TEXT_MAX = 400;

/** 一页取多少条：与手机端 mini-app.js 的 PAGE_SIZE 同一个数。 */
const PAGE_SIZE = 20;

/** 单次最多取多少条：与 app-spec.ts 的 MAX_APP_PAGE_SIZE 同一个数。 */
const MAX_PAGE_SIZE = 100;

/** 搜索词长度上限：与手机端 KEYWORD_MAX 同一个数。 */
const KEYWORD_MAX = 40;

function clip(value, max) {
  return String(value === undefined || value === null ? '' : value).slice(0, max);
}

let homePayload = {};

/** 正在提交：连点两下不能变成两笔（手机端 detail.vue 用 submitting 挡同一事）。 */
let submitting = false;

/**
 * 当前的列表搜索词。
 *
 * 存着而不是只放在输入框里：自动刷新会整块重画列表，输入框也跟着重建，
 * 不存这一份的话用户一边找记录、一边被每秒一次的重绘清掉关键词。
 */
let searchKeyword = '';
// 当前生效的汇总筛选（如 { date: "2026-12-06" }）：插件给的 query 原样合并进 home 请求体。
let summaryFilter = {};

/** 搜索框与它的清空按钮：只建一次，重画列表时不能把焦点和光标弄丢。 */
let searchInput = null;
let searchClear = null;
// 容器节点也存着：renderHome 会先清空 #home，靠 getElementById 找回来是找不到的，
// 那样每画一次就重建一个新输入框，焦点和光标一起丢。
let searchBox = null;

/** 服务端搜索的防抖定时器：边输边发等于一字一次查询。 */
let searchTimer = null;

/** 正在读首页：翻页连点与自动刷新撞在一起时不能让两个请求同时发。 */
let loadingHome = false;

function optionsFor(field) {
  const own = Array.isArray(field.options) && field.options.length ? field.options : null;
  const provided = homePayload && homePayload.options ? homePayload.options[field.key] : null;
  const source = own || (Array.isArray(provided) ? provided : []);
  return source
    .map((item) => ({ value: String(item && item.value ? item.value : ''), label: String((item && item.label) || (item && item.value) || '') }))
    .filter((item) => item.value);
}

function filterItems(items, keyword) {
  const needle = String(keyword || '').trim().toLowerCase();
  if (!needle) return items;
  // 展开区里的详情字段也参与匹配：用户记得住的往往是手机号或诊断，
  // 只搜标题的话那些记录在列表里根本找不到（手机端 filterItems 同判据）。
  const fieldsOf = (item) =>
    item && Array.isArray(item.fields)
      ? item.fields.flatMap((field) => [field && field.label, field && field.value])
      : [];
  return items.filter((item) =>
    [item && item.title, item && item.sub, item && item.amount, ...fieldsOf(item)].some(
      (field) => typeof field === 'string' && field.toLowerCase().includes(needle)
    )
  );
}

/**
 * 视图协议允许的色调：in = 进账/正常，out = 支出/告警，adjust = 调账。
 * 写别的就当没写——tone 会直接拼进类名，不收敛等于让插件决定 DOM 的 class。
 * 与手机端 mini-app.js 的 toneOf 同一白名单。
 */
function toneOf(value) {
  const raw = String(value === undefined || value === null ? '' : value);
  return raw === 'in' || raw === 'out' || raw === 'adjust' ? raw : '';
}

/** 行级预填只收标量，最多 MAX_PRESETS 个键。
 *
 * 上限必须不小于一个表单能声明的字段数（MAX_APP_FIELDS = 10），否则一个
 * 十个字段的表单永远填不全：超出的字段安静地空着，用户改完提交就把旧值清了。
 * 字符串长度同 PRESET_TEXT_MAX：主诉、备注这类长文本被截到 64 字，
 * 就是「打开编辑框发现后半句没了」。
 */
function presetValues(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const out = {};
  let count = 0;
  for (const key of Object.keys(source)) {
    if (!key || key.length > 64 || count >= MAX_PRESETS) continue;
    const value = source[key];
    if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = String(value);
    else if (typeof value === 'string') out[key] = value.slice(0, PRESET_TEXT_MAX);
    else continue;
    count += 1;
  }
  return out;
}

/** 列表行最多展开几条详情：与手机端 MAX_ITEM_FIELDS 同一个数。 */
const MAX_ITEM_FIELDS = 12;

/**
 * 列表行自带的详情键值对：与手机端 itemFields 同判据。
 *
 * 一行只有标题/副标题/金额三个位置，一条记录却常有八、九个字段。
 * label 与 value 都非空才保留，长度上限同 LIMIT.fieldLabel / fieldValue。
 */
function itemFields(source) {
  if (!Array.isArray(source)) return [];
  const out = [];
  for (const field of source) {
    if (!field || typeof field !== 'object') continue;
    const label = clip(String(field.label === undefined || field.label === null ? '' : field.label), LIMIT.fieldLabel);
    const value = clip(String(field.value === undefined || field.value === null ? '' : field.value), LIMIT.fieldValue);
    if (!label || !value) continue;
    out.push({ label: label, value: value });
    if (out.length >= MAX_ITEM_FIELDS) break;
  }
  return out;
}

/** 把一屏列表行画进容器：搜索重绘时复用，不再重画汇总与动作条。 */
function fillItems(list, items) {
  // 上一个画出去的分组标题：只在「与前一行不同」时再画一个，
  // 与手机端 isGroupStart 同一判据（搜索/翻页后同一组不相邻就重画）。
  let previousGroup = '';
  for (const item of items) {
    const group = clip(item.group, LIMIT.group);
    if (group && group !== previousGroup) list.append(el('div', 'item-group', group));
    previousGroup = group;
    const tone = toneOf(item.tone);
    // 有详情字段的行才可展开：普通行点下去什么也不该发生。
    const fields = itemFields(item.fields);
    const row = el('div', 'item ' + tone + (fields.length ? ' expandable' : ''));
    const main = el('div', 'item-main');
    main.append(el('span', 'item-title', clip(item.title, LIMIT.itemTitle)));
    if (item.sub) main.append(el('span', 'item-sub', clip(item.sub, LIMIT.itemSub)));
    row.append(main);
    if (item.amount !== undefined && item.amount !== null && item.amount !== '') {
      row.append(el('span', 'item-amount', clip(item.amount, LIMIT.itemAmount)));
    }
    let caret = null;
    let detail = null;
    if (fields.length) {
      // 展开箭头排在行内按钮之后（见下方 caret 的 append）：夹在「异常项数」和
      // 按钮之间时，它到底属于标题还是属于按钮一眼看不出来。
      caret = el('span', 'item-caret', '\u25be');
      // 详情整行铺开：标题/副标题/金额装不下的内容都在这里。
      // 先不 append：详情是 100% 宽的一块，插在行内按钮之前会把按钮顶到
      // 展开区下面去，展开后「补病史」跟着跳一次位置。
      detail = el('div', 'item-detail');
      for (const field of fields) {
        const line = el('div', 'detail-line');
        line.append(el('span', 'detail-label', field.label));
        line.append(el('span', 'detail-value', field.value));
        detail.append(line);
      }
      row.addEventListener('click', (event) => {
        // 点行内动作按钮不算「展开」：按钮要打开表单，不该同时把详情折叠掉。
        const target = event.target;
        if (target && target.closest && target.closest('.item-actions')) return;
        const open = row.classList.toggle('open');
        if (caret) caret.textContent = open ? '\u25b4' : '\u25be';
      });
    }
    // 没有 id 的动作点了也找不到动作（手机端同样丢掉）：宁可不画这个按钮。
    // 只认 app.json 里声明过的动作 id：插件写错一个 id 时该按钮不该出现，
    // 更不该点下去才报「找不到动作」。与手机端 itemActions 的 known 过滤同口径。
    const known = new Set((spec.actions || []).map((act) => act.id));
    const rowActions = (Array.isArray(item.actions) ? item.actions : []).filter(
      (act) => act && act.action && act.label && known.has(act.action)
    );
    // 一行最多三个：与手机端 MAX_ITEM_ACTIONS 同一个数。再多就说明这个应用
    // 该拆成两个，而且列表行不是工具条——电脑端也不该把整排按钮都画上。
    if (rowActions.length) {
      const bar = el('div', 'item-actions');
      for (const act of rowActions.slice(0, MAX_ITEM_ACTIONS)) {
        // 删除类动作单独配色（插件给 tone: 'danger'）：一行三个同款按钮里，
        // 不可撤回的那个不该长得跟「复诊」一模一样。
        const danger = act.tone === 'danger' || act.tone === 'delete';
        const button = el('button', 'item-action' + (danger ? ' danger' : ''), clip(act.label, LIMIT.actionLabel));
        button.type = 'button';
        button.dataset.rowAction = String(act.action || '').slice(0, 32);
        button.dataset.rowValues = JSON.stringify(presetValues(act.values));
        button.dataset.rowConfirm = clip(act.confirm, LIMIT.actionConfirm);
        bar.append(button);
      }
      row.append(bar);
    }
    // 顺序：行头（标题/金额/按钮）→ 展开箭头 → 展开区。
    if (caret) row.append(caret);
    if (detail) row.append(detail);
    list.append(row);
  }
}

/** 筛选参数折成一个稳定字符串：用来判断哪张卡片是当前生效的筛选。 */
function filterKeyOf(input) {
  if (!input || typeof input !== 'object') return '';
  const keys = Object.keys(input).sort();
  if (!keys.length) return '';
  return keys.map((key) => key + '=' + String(input[key])).join('&');
}

/** 服务端搜索：app.json 声明了 home.search 才把关键词发给插件。 */
function serverSearchNow() {
  return Boolean(spec.home && spec.home.search === true);
}

/** app.json 的 home.pageSize → 每次取多少条：与手机端 pageSizeOf 同判据。 */
function pageSizeOf(home) {
  const declared = Number(home && home.pageSize);
  if (!Number.isFinite(declared) || declared <= 0) return PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.trunc(declared));
}

/**
 * 首页的请求体：与手机端 homeBody 同判据。
 *
 * - 总是带 limit，让插件知道页大小，而不是自己拍一个数；
 * - offset 只在翻页时出现，第一页不带；
 * - keyword 只在应用声明了 home.search: true 时才发——没声明的插件不认这个参数，
 *   发了不会生效，客户端却会误以为搜到了全量。
 */
function homeBody(home, options) {
  const source = home && typeof home === 'object' ? home : {};
  const body = source.body && typeof source.body === 'object' ? Object.assign({}, source.body) : {};
  const filter = options && options.filter;
  if (filter && typeof filter === 'object') Object.assign(body, filter);
  body.limit = pageSizeOf(source);
  const offset = Number(options && options.offset);
  if (Number.isFinite(offset) && offset > 0) body.offset = Math.trunc(offset);
  const keyword = String((options && options.keyword) || '').trim().slice(0, KEYWORD_MAX);
  if (source.search === true && keyword) body.keyword = keyword;
  return body;
}

/**
 * 追加一页：只有 items 累加，其余键以新一页为准。
 *
 * 汇总不累加：插件返回的 summary 是「当前的全量统计」而不是「这一页的统计」，
 * 两页相加会变成用户看不懂的数。与手机端 mergeHome 同一语义。
 */
function mergeHome(previous, next) {
  const fresh = next && typeof next === 'object' ? next : {};
  if (!previous || typeof previous !== 'object') return fresh;
  const merged = Object.assign({}, fresh);
  merged.items = (Array.isArray(previous.items) ? previous.items : []).concat(
    Array.isArray(fresh.items) ? fresh.items : []
  );
  return merged;
}

/** 列表里真正要画的行：没有标题的行画出来只是一个空框（手机端同样丢掉）。 */
function visibleSourceItems() {
  return (Array.isArray(homePayload.items) ? homePayload.items : []).filter(
    (item) => item && clip(item.title, LIMIT.itemTitle)
  );
}

/** 已加载多少条：翻页时当 offset，必须与插件看到的条数一致。 */
function loadedCount() {
  return Array.isArray(homePayload.items) ? homePayload.items.length : 0;
}

/**
 * 重画列表行（含「没有匹配的记录」空态）。
 *
 * 只重画列表而不是整页：整页重画会把搜索框一起重建，焦点和光标跟着丢，
 * 用户打到第二个字就发现输入框不在了。
 */
function paintList(serverSearch) {
  const list = document.getElementById('items');
  if (!list) return;
  list.replaceChildren();
  const items = visibleSourceItems();
  // 服务端搜索时不再本地二次过滤：插件可能按备注、手机号这类界面上看不到的
  // 字段匹配，再过滤一遍会把插件刚找出来的记录又吐掉（手机端 visibleItems 同判据）。
  const shown = serverSearch ? items : filterItems(items, searchKeyword);
  if (!shown.length && searchKeyword) {
    const miss = el('div', 'empty');
    miss.append(el('strong', '', '没有匹配的记录'));
    miss.append(el('span', '', '换个关键词试试，或者清空搜索。'));
    list.append(miss);
    return;
  }
  fillItems(list, shown);
}

/** 「加载更多」的文案：插件不给 total 就不提总数，不拿已加载条数冒充。 */
function moreLabel() {
  const total = Number(homePayload.total);
  if (Number.isFinite(total) && total > 0) return '加载更多（共 ' + Math.trunc(total) + ' 条）';
  return '加载更多';
}

/**
 * 搜索框只建一次。
 *
 * 声明了 home.search 的应用把关键词发给插件（停顿 300ms 再发，边输边发等于
 * 一字一次查询，插件的数据库先被打垮）；没声明的仍只在已拿到的这批里过滤，
 * 行为与以前完全一致。
 */
function ensureSearch(serverSearch) {
  if (searchBox && searchInput) {
    searchInput.value = searchKeyword;
    if (searchClear) searchClear.style.display = searchKeyword ? '' : 'none';
    return searchBox;
  }
  const created = el('div', 'search');
  created.id = 'search';
  searchBox = created;
  searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'search-input';
  // 占位默认文案是记账语境的（姓名/备注/金额）；应用能在 app.json 的
  // home.searchHint 里换成自己的说法，如「搜姓名、手机号、病种或检验项」。
  searchInput.placeholder = (spec.home && spec.home.searchHint) || '搜姓名、备注或金额';
  searchInput.value = searchKeyword;
  searchClear = el('button', 'search-clear', '×');
  searchClear.type = 'button';
  searchClear.title = '清空搜索';
  // 空输入时没有东西可清：按钮藏着，省下窄屏里的宽度，也避免点了没反应。
  searchClear.style.display = searchKeyword ? '' : 'none';
  searchClear.addEventListener('click', () => {
    searchKeyword = '';
    searchInput.value = '';
    searchClear.style.display = 'none';
    searchInput.focus();
    if (serverSearchNow()) {
      // 服务端搜索的结果只有插件能给，清空必须重新取第一页。
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = null;
      refresh({});
    } else {
      paintList(false);
    }
  });
  searchInput.addEventListener('input', () => {
    searchKeyword = searchInput.value;
    if (searchClear) searchClear.style.display = searchKeyword ? '' : 'none';
    // 没声明服务端搜索：本地过滤，输入时不抖、断网也能用。
    if (!serverSearchNow()) {
      paintList(false);
      return;
    }
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      // 关键词变了，offset 必须归零：否则翻过的页数和词对不上。
      refresh({});
    }, 300);
  });
  created.append(searchInput);
  created.append(searchClear);
  return created;
}

function renderHome(payload, options) {
  // 重画会把搜索框从 DOM 摘下再放回，摘下的瞬间浏览器就把焦点交给了 body。
  // 记一下焦点和光标，画完还原：30 秒自动刷新赶上用户打字时最要紧。
  const hadSearchFocus = !!searchInput && document.activeElement === searchInput;
  const caretPos = hadSearchFocus ? searchInput.selectionStart : null;
  const append = options && options.append === true;
  const next = payload && typeof payload === 'object' ? payload : {};
  // 翻页只累加 items，汇总/空态/提示以新一页为准（与手机端 mergeHome 同语义）。
  homePayload = append ? mergeHome(homePayload, next) : next;
  const root = document.getElementById('home');
  root.replaceChildren();
  const summary = (Array.isArray(homePayload.summary) ? homePayload.summary : []).filter(
    (item) => item && clip(item.label, LIMIT.summaryLabel) && clip(item.value, LIMIT.summaryValue)
  );
  if (summary.length) {
    const strip = el('div', 'summary');
    const activeKey = filterKeyOf(summaryFilter);
    for (const item of summary) {
      // 插件给 query 的卡片就是一枚筛选开关：点「今日」只留今天的记录，
      // 再点一下改回全部——统计数字离「我想看这几条」只差一次点击。
      const query = item.query && typeof item.query === 'object' ? item.query : null;
      const card = query ? el('button', 'metric filter') : el('div', 'metric');
      if (query) {
        card.type = 'button';
        const on = activeKey !== '' && filterKeyOf(query) === activeKey;
        card.classList.toggle('active', on);
        card.setAttribute('aria-pressed', on ? 'true' : 'false');
        card.addEventListener('click', () => {
          summaryFilter = on ? {} : query;
          // 筛选变了，已经翻过的页数作废，从第一页重新拉。
          void refresh({});
        });
      }
      card.append(el('span', 'metric-label', clip(item.label, LIMIT.summaryLabel)));
      card.append(el('strong', 'metric-value ' + toneOf(item.tone), clip(item.value, LIMIT.summaryValue)));
      strip.append(card);
    }
    root.append(strip);
    if (activeKey) {
      const note = el('div', 'filter-note');
      note.append(el('strong', '', '正在筛选'));
      note.append(document.createTextNode(' · 再点一下高亮的卡片回到全部记录'));
      root.append(note);
    }
  }

  const serverSearch = serverSearchNow();
  const items = visibleSourceItems();
  // 记录多到值得搜、或应用声明了服务端搜索，就给搜索框。
  if (items.length > 3 || serverSearch) {
    root.append(ensureSearch(serverSearch));
  } else {
    // 不需要搜索框时不要拿着一个用不上的关键词：它同时是自动刷新的开关
    // （见 startAutoRefresh），留着会把刷新永久挂住。
    searchKeyword = '';
    if (searchInput) searchInput.value = '';
  }

  // 服务端搜索可能刚好零条：仍要画列表容器，才能给出「没有匹配的记录」。
  if (items.length || (serverSearch && searchKeyword)) {
    const list = el('div', 'items');
    list.id = 'items';
    root.append(list);
    paintList(serverSearch);
    // more: true 是插件说「后面还有」的唯一方式，没写就不画按钮。
    if (homePayload.more === true) {
      const more = el('button', 'load-more', moreLabel());
      more.type = 'button';
      more.addEventListener('click', async () => {
        // 先置灰：网络慢时用户会反复点，靠一次请求挡不住。
        more.disabled = true;
        const ok = await refresh({ append: true });
        // 失败时列表没重画，刚置灰的按钮还在原地；不恢复它，用户点一次断网就
        // 再也加载不了后面的记录（只能整页刷新，已翻过的页全丢）。
        if (!ok) more.disabled = false;
      });
      root.append(more);
    }
  } else if (homePayload.empty) {
    const empty = el('div', 'empty');
    empty.append(el('strong', '', clip(homePayload.empty.title, LIMIT.emptyTitle) || '还没有记录'));
    if (homePayload.empty.hint) empty.append(el('span', '', clip(homePayload.empty.hint, LIMIT.hint)));
    root.append(empty);
  }

  if (homePayload.hint) root.append(el('div', 'hint', clip(homePayload.hint, LIMIT.hint)));
  document.getElementById('updated').textContent = new Date().toLocaleTimeString();
  if (hadSearchFocus && searchInput && document.contains(searchInput)) {
    searchInput.focus();
    if (caretPos !== null && typeof caretPos === "number") {
      try {
        searchInput.setSelectionRange(caretPos, caretPos);
      } catch {}
    }
  }
}

/**
 * 拉一页首页数据并重画。返回「这次真画成了没有」。
 *
 * 返回值存在的原因：调用方（加载更多按钮）需要知道失败时要不要把按钮解回来，
 * 而错误文案已经写进 #status，不必再抛一次。
 */
async function refresh(options) {
  const append = options && options.append === true;
  if (loadingHome) return false;
  loadingHome = true;
  const status = document.getElementById('status');
  status.textContent = '读取中…';
  try {
    // offset / keyword 只在真用得上时才被带进去（见 homeBody）。
    const body = homeBody(spec.home, {
      offset: append ? loadedCount() : 0,
      keyword: searchKeyword,
      filter: summaryFilter,
    });
    renderHome(await call(spec.home.route, spec.home.method, body), { append: append });
    status.textContent = '';
    return true;
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error);
    return false;
  } finally {
    loadingHome = false;
  }
}

/**
 * app.json 的 refreshSeconds → 定时器毫秒数，0 表示不自动刷新。
 *
 * 与手机端 mini-app.js 的 refreshDelay 同判据：两端算得不一样，同一份
 * app.json 会在电脑和手机上变成两个刷新节奏，插件的数据库先被打垮。
 * 下限 5 秒是协议层的约定（app-spec.ts 的 MIN_REFRESH_SECONDS）。
 */
function refreshDelay(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.max(5, Math.floor(value)) * 1000;
}

/**
 * 按 refreshSeconds 定时重拉首页。三种情况必须先放过：
 * 标签页在后台、底下这张表开着、上一次还在读——换掉列表会让用户
 * 填到一半的内容消失，而数据晚几秒远没这么严重。
 */
function startAutoRefresh() {
  const delay = refreshDelay(spec.refreshSeconds);
  if (!delay) return;
  setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    if (document.getElementById('sheet').classList.contains('open')) return;
    // 用户正在按关键词找记录：换掉列表等于把他找的东西弄丢（手机端同样跳过）。
    if (searchKeyword) return;
    const status = document.getElementById('status');
    if (status && status.textContent === '读取中…') return;
    // 正在翻页/手动刷新时不插一脚：同一个 offset 发两次会画出重复行。
    if (loadingHome) return;
    refresh();
  }, delay);
}

/**
 * 只认真实存在的日历日。
 *
 * 与手机端 mini-app.js 的 isDateString 同判据：2026-02-30 交给 Date 会被
 * 自动进位成 3 月 2 日，于是一个填错的日子静默变成另一天。预填值来自插件
 * 时绕过日期控件，所以这里必须回读一次日历。
 */
function isDateString(raw) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw));
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

/** 本地日历日的今天：按电脑所在时区算，不能用 toISOString（那是 UTC，晚上差一天）。 */
function todayIso() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

/**
 * 只认 24 小时制的 HH:mm。
 *
 * 与手机端 mini-app.js 的 isTimeString、app-spec.ts 的 TIME_PATTERN 同一判据：
 * 同一个时刻只能有一种写法，插件才能直接按字符串排序、比区间。
 * （这段代码在模板字符串里，注释不能写反引号，否则会把字符串截断。）
 */
function isTimeString(raw) {
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(String(raw));
}

/**
 * YYYY-MM-DD HH:mm 是否是合法时刻：日期部分还得真日历存在。
 * 与手机端 mini-app.js 的 isDateTimeStamp、app-spec.ts 的 DATETIME_PATTERN 同一判据。
 */
function isDateTimeStamp(raw) {
  const match = /^(\d{4})-(\d{2})-(\d{2}) ([01]\d|2[0-3]):([0-5]\d)$/.exec(String(raw));
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * datetime-local 控件的值与协议值的互换：控件用 2026-01-31T14:30，
 * 协议用 2026-01-31 14:30。只差一个字符，但两边各写一遍才是错的——
 * 转换只放在这两处，别在别处再猜一次。
 */
function stampToControl(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  return isDateTimeStamp(text) ? text.replace(' ', 'T') : '';
}

function stampFromControl(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  return /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(text) ? text.replace('T', ' ') : text;
}

/**
 * 字段上下界的实际值：写死的数字/日期原样返回，'today' 换成今天，没写返回 null。
 * 与手机端 mini-app.js 的 boundOf 同一判据。
 */
function boundOf(field, which) {
  const raw = field[which];
  if (raw === undefined || raw === null || raw === '') return null;
  if (raw === 'today') return todayIso();
  return raw;
}

/**
 * 把选中的图片压成 jpeg data URL。阶梯与 browser-bridge.ts 的 encodePickedImage
 * 一致：先按长边缩，再逐级降质量，直到落进宿主的单图上限。
 *
 * 上限用 120000 而不是 /call 路由的 256KB：同一个值在主进程也有校验
 * （attachments.ts），两端用同一个数才不会出现「页面上传成功、后端拒绝」。
 */
const IMAGE_MAX_CHARS = 120000;
const IMAGE_EDGES = [1600, 1200, 900];
const IMAGE_QUALITIES = [82, 70, 58];

function drawJpeg(bitmap, edge, quality) {
  const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('这台设备画不了缩略图');
  // 报告单多为白底黑字，先铺白底再画：直接 JPEG 会把透明区压成黑块。
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', quality / 100);
}

async function encodePickedImage(file) {
  if (!/^image\//.test(String(file.type || ''))) throw new Error('请选择一张图片');
  if (!file.size) throw new Error('这张图是空的');
  const bitmap = await createImageBitmap(file);
  try {
    let smallest = '';
    for (const edge of IMAGE_EDGES) {
      for (const quality of IMAGE_QUALITIES) {
        const dataUrl = drawJpeg(bitmap, edge, quality);
        if (dataUrl.length <= IMAGE_MAX_CHARS) return dataUrl;
        smallest = dataUrl;
      }
    }
    // 全部阶梯都超限：把最小的一档发出去，交给插件报「图太大」而不是
    // 让用户对着一个「处理中…」永远转圈。
    if (smallest && smallest.length <= IMAGE_MAX_CHARS * 1.5) return smallest;
    throw new Error('这张图太大，请裁剪后再选');
  } finally {
    bitmap.close();
  }
}

function buildBody(action, values, requestId) {
  const body = {};
  for (const field of action.fields || []) {
    // 开关没有「空值」：关着就是 false，必须主动发，否则插件分不清「关了」和「没这一项」。
    if (field.type === 'switch') {
      body[field.key] = values[field.key] === true;
      continue;
    }
    // image 的值是一整条 jpeg data URL，不能走下面的空白裁剪与 400 字截断：
    // 截断后仍是一个合法字符串，插件拿到的却是半张图，且没有人会报错。
    if (field.type === 'image') {
      const picked = String(values[field.key] === undefined ? '' : values[field.key]);
      if (picked) body[field.key] = picked;
      else if (field.required === true) throw new Error('请选择「' + (field.label || field.key) + '」');
      continue;
    }
    const raw = String(values[field.key] === undefined ? '' : values[field.key]).trim();
    if (!raw) {
      if (field.required === true) throw new Error('请填写「' + (field.label || field.key) + '」');
      continue;
    }
    const label = field.label || field.key;
    const lowest = boundOf(field, 'min');
    const highest = boundOf(field, 'max');
    if (field.type === 'date') {
      // 日期形状不对要当场拒绝，而不是把一个看着像日期的字符串发给插件。
      if (!isDateString(raw)) throw new Error('「' + label + '」要选一个日期');
      // 区间按字符串比：YYYY-MM-DD 的字典序就是时间序。
      if (typeof lowest === 'string' && raw < lowest) {
        throw new Error('「' + label + '」不能早于 ' + lowest);
      }
      if (typeof highest === 'string' && raw > highest) {
        throw new Error('「' + label + '」不能晚于 ' + highest);
      }
      body[field.key] = raw;
    } else if (field.type === 'time') {
      // 时间比日期更容易手写成 9:5 / 下午三点，当场拒比扔给插件好：
      // 插件要排时段冲突，一个不规整的时刻会让比较结果静默出错。
      if (!isTimeString(raw)) throw new Error('「' + label + '」要选一个时间（HH:mm）');
      body[field.key] = raw;
    } else if (field.type === 'datetime') {
      // 只选了日期或只选了时刻都算没填完：插件收到的会是一个「当地零点」的假时刻。
      if (!isDateTimeStamp(raw)) throw new Error('「' + label + '」要选日期和时间');
      if (typeof lowest === 'string' && lowest.length >= 16 && raw < lowest) {
        throw new Error('「' + label + '」不能早于 ' + lowest);
      }
      if (typeof highest === 'string' && highest.length >= 16 && raw > highest) {
        throw new Error('「' + label + '」不能晚于 ' + highest);
      }
      body[field.key] = raw;
    } else if (field.type === 'select') {
      const options = optionsFor(field);
      if (options.length && !options.some((item) => item.value === raw)) throw new Error('「' + label + '」不在可选项里');
      body[field.key] = raw;
    } else if (field.type === 'money') {
      const yuan = Number(raw);
      if (!Number.isFinite(yuan)) throw new Error('「' + label + '」要填数字');
      if (yuan < 0 && field.signed !== true) throw new Error('「' + label + '」不能是负数');
      if (typeof lowest === 'number' && yuan < lowest) {
        throw new Error('「' + label + '」不能小于 ' + lowest);
      }
      if (typeof highest === 'number' && yuan > highest) {
        throw new Error('「' + label + '」不能大于 ' + highest);
      }
      const cents = Math.round(yuan * 100);
      // 与手机端同一个上限：电脑上能提交、手机上被拒的钱数比不支持更伤人。
      if (Math.abs(cents) > MAX_MONEY_CENTS) throw new Error('「' + label + '」太大了');
      // 0 默认算「没填」；插件写明了下界允许 0（如 min: 0）时才当真。
      if (cents === 0 && !(typeof lowest === 'number' && lowest <= 0)) {
        throw new Error('「' + label + '」不能是 0');
      }
      body[field.key] = cents;
    } else if (field.type === 'number') {
      const value = Number(raw);
      if (!Number.isInteger(value)) throw new Error('「' + label + '」要填整数');
      if (value < 0 && field.signed !== true) throw new Error('「' + label + '」不能是负数');
      if (typeof lowest === 'number' && value < lowest) {
        throw new Error('「' + label + '」不能小于 ' + lowest);
      }
      if (typeof highest === 'number' && value > highest) {
        throw new Error('「' + label + '」不能大于 ' + highest);
      }
      if (Math.abs(value) > MAX_NUMBER) throw new Error('「' + label + '」太大了');
      if (value === 0 && !(typeof lowest === 'number' && lowest <= 0)) {
        throw new Error('「' + label + '」不能是 0');
      }
      body[field.key] = value;
    } else {
      body[field.key] = raw.slice(0, 400);
    }
  }
  if (action.requestId === true) {
    // 幂等键由「打开表单」时生成、整个表单生命周期共用（见 openSheet）。
    // 每次提交新造一个键等于没有幂等：网络超时用户再点一次，插件当成
    // 两次操作，借记账应用就会重复扣款。
    body.requestId = requestId || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
  }
  return body;
}

/**
 * 字段的预填值：行级预填（点某一行带来的 id）优先，其次才是 app.json 的 default。
 * 行级值永远更具体（删张三那条），不能被一条写在 app.json 里的默认值盖掉。
 * 与手机端 mini-app.js 的 initialValues 同优先级。
 */
function presetValueOf(field, presets) {
  if (presets && typeof presets === 'object' && presets[field.key] !== undefined) {
    return presets[field.key];
  }
  return field.default;
}

function openSheet(action, presets, confirmText, titleText) {
  const sheet = document.getElementById('sheet');
  const form = document.getElementById('sheet-form');
  // 标题优先用行内按钮自己的文案：同一份表单从「复诊」进来时标题该是
  // 「复诊」，而不是底部动作条上的「手动登记」——否则用户以为点错了入口。
  document.getElementById('sheet-title').textContent = titleText || action.label || action.id;
  form.replaceChildren();
  const presetOf = (field) => presetValueOf(field, presets);
  for (const field of action.fields || []) {
    if (field.type === 'hidden') {
      // 不画控件也不画标签：它的值只来自行级预填（或 default），用户不该看到
      // 一串 uuid。但仍要留一个 type=hidden 的 input，提交时是按 DOM 元素
      // 收集值的，不留就丢了这个键。
      const hidden = document.createElement('input');
      hidden.type = 'hidden';
      hidden.name = field.key;
      const preset = presetOf(field);
      if (preset !== undefined && preset !== null) hidden.value = String(preset);
      form.append(hidden);
      continue;
    }
    const label = el('label', 'field');
    label.append(el('span', 'field-label', (field.label || field.key) + (field.required === true ? ' *' : '')));
    let input;
    if (field.type === 'image') {
      // 选图控件由三部分组成：缩略预览、选图按钮、以及真正提交的 hidden input。
      // 值只写在 hidden 上，submit 的收值循环认的是 name+value，不用为图片再开通道。
      input = document.createElement('input');
      input.type = 'hidden';
      input.name = field.key;
      const preview = document.createElement('img');
      preview.className = 'image-preview';
      preview.alt = '已选图片';
      preview.hidden = true;
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = 'image/*';
      // 手机上 accept="image/*" 会直接给相机/相册；这里不加 capture，
      // 否则安卓只会打开相机，反而选不了相册里已有的报告单照片。
      picker.className = 'image-picker';
      const status = el('span', 'field-hint', '未选择图片');
      picker.addEventListener('change', async () => {
        const file = picker.files && picker.files[0];
        if (!file) return;
        status.textContent = '处理中…';
        try {
          const dataUrl = await encodePickedImage(file);
          input.value = dataUrl;
          preview.src = dataUrl;
          preview.hidden = false;
          // 体积写出来是为了让用户判断识别质量：压过头的图文字会糊。
          status.textContent = Math.round(dataUrl.length / 1024) + ' KB';
        } catch (error) {
          input.value = '';
          preview.hidden = true;
          status.textContent = error instanceof Error ? error.message : '这张图读不出来';
        }
      });
      const wrap = el('span', 'field-image');
      wrap.append(preview, picker, status);
      label.append(wrap);
      form.append(label);
      form.append(input);
      continue;
    }
    if (field.type === 'select') {
      input = document.createElement('select');
      const options = optionsFor(field);
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = options.length ? '请选择' : '没有可选项';
      input.append(blank);
      for (const option of options) {
        const node = document.createElement('option');
        node.value = option.value;
        node.textContent = option.label;
        input.append(node);
      }
      const preset = presetOf(field);
      const wanted = preset === undefined || preset === null ? '' : String(preset);
      if (wanted && options.some((option) => option.value === wanted)) input.value = wanted;
    } else if (field.type === 'textarea') {
      input = document.createElement('textarea');
      input.rows = 3;
    } else if (field.type === 'switch') {
      input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = presetOf(field) === true;
    } else if (field.type === 'date') {
      input = document.createElement('input');
      input.type = 'date';
      // 默认今天（本地时区），与手机端 initialValues 一致：登记、随访多半是当天。
      // 今天落在插件声明的区间外时就收敛到边界，不让用户先挨一句报错。
      const preset = presetOf(field);
      const lowest = boundOf(field, 'min');
      const highest = boundOf(field, 'max');
      // 预填日期要回读一次日历：插件写一个 2 月 30 日，不能变成看着正常的另一天。
      let value = typeof preset === 'string' && isDateString(preset) ? preset : todayIso();
      if (typeof lowest === 'string' && value < lowest) value = lowest;
      if (typeof highest === 'string' && value > highest) value = highest;
      input.value = value;
      if (typeof lowest === 'string') input.min = lowest;
      if (typeof highest === 'string') input.max = highest;
    } else if (field.type === 'datetime') {
      input = document.createElement('input');
      // 内建浏览器（Chromium）的 datetime-local 就是「日期 + 时刻」一个控件，
      // 比两个框少一次点击；手机端没有对应控件，所以那边是两个 picker。
      input.type = 'datetime-local';
      // 不默认填「今天几点」：猜一个 09:00 会被当成用户确认过的时间发出去。
      // 只有插件写死的 default 合法时才预填，并收敛到声明区间内。
      const preset = presetOf(field);
      const lowest = boundOf(field, 'min');
      const highest = boundOf(field, 'max');
      let value = stampToControl(preset);
      if (value && typeof lowest === 'string' && value < stampToControl(lowest)) {
        value = stampToControl(lowest);
      }
      if (value && typeof highest === 'string' && value > stampToControl(highest)) {
        value = stampToControl(highest);
      }
      input.value = value;
      // 控件的 min/max 要的是同一种「T」写法，否则控件的边界静默失效。
      if (typeof lowest === 'string') input.min = stampToControl(lowest);
      if (typeof highest === 'string') input.max = stampToControl(highest);
    } else if (field.type === 'time') {
      input = document.createElement('input');
      input.type = 'time';
      // 不默认填当前时间：登记「昨天下午到店」这类回填时，预填一个现在的时间
      // 反而比空白更容易错提交，用户得先删掉再选。
      const preset = presetOf(field);
      if (typeof preset === 'string' && isTimeString(preset)) input.value = preset;
    } else {
      input = document.createElement('input');
      input.type = field.type === 'money' || field.type === 'number' ? 'number' : 'text';
      if (field.type === 'money') {
        input.step = '0.01';
        // 触屏上 type=number 未必出数字键盘（部分浏览器只给全键盘），
        // inputmode 才是「指定弹什么键盘」的那一个属性。
        input.inputMode = 'decimal';
      }
      if (field.type === 'number') {
        input.step = '1';
        input.inputMode = 'numeric';
      }
      if (field.type === 'text') {
        // 只有 text 有 input 修饰：电话/邮箱交给原生 type（浏览器会做格式提示），
        // 身份证与纯数字只能靠 inputmode——后者不接受字母，但值是字符串。
        const mode = field.input || 'text';
        if (mode === 'tel' || mode === 'email') input.type = mode;
        if (mode === 'idcard') input.inputMode = 'numeric';
        if (mode === 'digit') input.inputMode = 'decimal';
      }
      // 上下界也交给原生控件：能选的就不让它填错，提交前那一层再兜一次。
      const lowest = boundOf(field, 'min');
      const highest = boundOf(field, 'max');
      if (typeof lowest === 'number') input.min = String(lowest);
      if (typeof highest === 'number') input.max = String(highest);
      const preset = presetOf(field);
      if (preset !== undefined && preset !== null) input.value = String(preset);
    }
    input.name = field.key;
    if (field.hint) label.append(el('span', 'field-hint', String(field.hint)));
    label.append(input);
    form.append(label);
  }
  // 按钮写动作名，不写确认语：删除动作的 confirm 是一整句（「确认删除 张伟
  // 2026-12-06 这条登记？删除后不能恢复。」），塞进按钮里既撑破卡片，又让人
  // 以为点下去就直接删了。真正那一问仍在提交前弹。
  // 提交按钮跟标题走：从「复诊」进来的表单如果写着「手动登记」，一行里两个
  // 名字指同一个动作，用户会怀疑自己走错了入口。
  const submit = el('button', 'primary', titleText || action.label || '提交');
  submit.type = 'submit';
  form.append(submit);
  document.getElementById('sheet-status').textContent = '';
  sheet.dataset.action = action.id;
  sheet.dataset.confirm = confirmText || '';
  // 一个表单一个幂等键：成功关掉后下次打开是新的一份，失败重试仍用这一个。
  if (action.requestId === true) {
    sheet.dataset.requestId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
  } else {
    delete sheet.dataset.requestId;
  }
  sheet.classList.add('open');
  // 跳过隐藏字段：焦点落在一个看不见的 input 上，光标就像凭空消失。
  // 带预填值的字段不抢焦点：从「补病史」进来时第一个控件是「或从列表选」，
  // 光标落在下拉里，用户得先点一下文本框才能开始打字。跳到第一个空字段。
  const filled = new Set(
    Object.entries(presets || {})
      .filter(([, value]) => value !== '' && value !== null && value !== undefined)
      .map(([key]) => key),
  );
  const controls = [...form.querySelectorAll('input:not([type="hidden"]),select,textarea')];
  // 已经有值的控件同样算「填过了」：日期默认今天、从「复诊」进来带着
  // 姓名性别年龄，光标落上去等于让用户先按一下 Tab 才能开始写。
  for (const field of controls) {
    if (field.value !== "" && field.value !== null && field.value !== undefined) filled.add(field.name);
  }
  // 优先落在第一个空的文本框：病种第 2、3 项是「选不选都行」的下拉，
  // 光标丢进去既不像在等输入，也不是必填。
  const first =
    controls.find((field) => !filled.has(field.name) && field.tagName !== "SELECT") ||
    controls.find((field) => !filled.has(field.name)) ||
    controls[0];
  if (first) first.focus();
}

// Esc 关弹层：电脑端填到一半想退出，不用离开键盘去点右上角那个 ×。
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const sheet = document.getElementById('sheet');
  if (!sheet || !sheet.classList.contains('open')) return;
  sheet.classList.remove('open');
});

document.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.dataset.rowAction) {
    const action = (spec.actions || []).find((item) => item.id === target.dataset.rowAction);
    if (action) {
      let presets = {};
      try {
        presets = JSON.parse(target.dataset.rowValues || '{}');
      } catch (error) {
        presets = {};
      }
      const titleText = String(target.textContent || '').trim().slice(0, 20);
      openSheet(action, presets, target.dataset.rowConfirm || '', titleText);
    }
  }
  if (target.dataset.actionId) {
    const action = (spec.actions || []).find((item) => item.id === target.dataset.actionId);
    if (action) openSheet(action);
  }
  if (target.dataset.close === 'sheet') document.getElementById('sheet').classList.remove('open');
  if (target.id === 'refresh') refresh();
});

document.getElementById('sheet-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submitting) return;
  const sheet = document.getElementById('sheet');
  const action = (spec.actions || []).find((item) => item.id === sheet.dataset.action);
  if (!action) return;
  const form = event.target;
  const values = {};
  for (const element of form.querySelectorAll('input,select,textarea')) {
    // 开关没有 value（永远是 on），只能读 checked。
    // datetime-local 给的是 YYYY-MM-DDTHH:mm，提交前换回协议里的空格形式。
    values[element.name] =
      element.type === 'checkbox'
        ? element.checked
        : element.type === 'datetime-local'
          ? stampFromControl(element.value)
          : element.value;
  }
  // 行级确认语比动作级更具体（「删除张三这条登记？」），有它就用它。
  const confirmText = sheet.dataset.confirm || action.confirm || '';
  if (confirmText && !window.confirm(confirmText)) return;
  const status = document.getElementById('sheet-status');
  const button = form.querySelector('button.primary');
  try {
    const body = buildBody(action, values, sheet.dataset.requestId);
    status.textContent = '提交中…';
    // 按钮同时置灰：网络慢时用户会反复点，靠一行「提交中…」挡不住。
    submitting = true;
    if (button) button.disabled = true;
    await call(action.route, action.method, body);
    sheet.classList.remove('open');
    await refresh();
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    submitting = false;
    if (button) button.disabled = false;
  }
});

refresh();
startAutoRefresh();
`

const HOST_STYLE = String.raw`
:root { color-scheme: light dark; --bg: #0f1216; --panel: #171c22; --line: #242c35; --text: #e7ecf2; --muted: #8b97a6; --accent: #3f8cff; --ok: #3fbf7f; --warn: #e0a13a; }
@media (prefers-color-scheme: light) { :root { --bg: #f6f8fb; --panel: #ffffff; --line: #e3e8ef; --text: #16202b; --muted: #64748b; } }
* { box-sizing: border-box; }
/* 竖排一列、至少一屏高：main 吃掉剩余高度，吸底动作条才会真的待在底部。
   flex 而不是 calc(100vh - header)，header 高度变了也不用跟着改这里。 */
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; display: flex; flex-direction: column; min-height: 100vh; }
/* flex: none：header/footer 不参与拉伸，剩余高度全部留给 main。 */
header { display: flex; align-items: center; gap: 10px; padding: 14px 18px; border-bottom: 1px solid var(--line); background: var(--panel); position: sticky; top: 0; flex: none; z-index: 3; }
header h1 { font-size: 15px; margin: 0; }
header .tag { font-size: 11px; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: 1px 8px; }
header .spacer { flex: 1; }
/* logo：与电脑端应用列表、手机端同一套规则（图片 > emoji > 名字首字）。 */
header .logo { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 9px; overflow: hidden; font-size: 15px; font-weight: 600; line-height: 1; flex: 0 0 auto; }
header .logo img { width: 28px; height: 28px; object-fit: cover; display: block; }
header button { background: transparent; color: var(--muted); border: 1px solid var(--line); border-radius: 8px; padding: 4px 10px; cursor: pointer; }
/* 竖排一列并撑满 header 以下：记录只有两三条时，动作条也该待在页面底部，
   而不是浮在中间、下面留一大片空白。 */
main { padding: 18px; display: flex; flex-direction: column; gap: 14px; width: 100%; max-width: 760px; margin: 0 auto; flex: 1 1 auto; }
#home { flex: 1 1 auto; display: grid; gap: 12px; align-content: start; }
/* 76px 是四张卡在 390px 手机宽度下并排的下界：4×76 + 3×6 = 322 < 354。
   再宽一点第四条就会掉到第二行，单独占一整行反而更占地方。 */
.summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(76px, 1fr)); gap: 6px; }
/* 卡片兼作筛选开关：button 要清掉原生外观，边框与内边距跟 div 版一致。 */
.metric { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 7px 10px; display: grid; gap: 1px; font: inherit; color: var(--text); text-align: left; min-width: 0; }
.metric.filter { cursor: pointer; transition: border-color .12s ease, background-color .12s ease; }
/* hover 只提背景：边框一旦也用 accent，鼠标停在哪张卡上就像那张卡在筛选。 */
.metric.filter:hover { background: color-mix(in srgb, var(--text) 5%, var(--panel)); }
.metric.filter.active:hover { background: color-mix(in srgb, var(--accent) 12%, var(--panel)); }
.metric.filter.active { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, var(--panel)); }
.metric.filter.active .metric-label { color: var(--accent); }
.metric-label { color: var(--muted); font-size: 11px; }
.metric-value { font-size: 17px; line-height: 1.25; font-variant-numeric: tabular-nums; }
/* 动作条是 sticky，自己占着文档流末尾的位置，滚到底时不会被它压住；
   这里只留一点呼吸，不再按动作条高度空出一整块（那样两条记录也要滚动）。 */
.items { display: grid; gap: 8px; padding-bottom: 12px; }
.item { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; transition: border-color .12s ease, background-color .12s ease; }
.item.expandable { cursor: pointer; }
.item.expandable:hover { border-color: color-mix(in srgb, var(--accent) 55%, var(--line)); }
.item.open { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 6%, var(--panel)); }
.item-caret { color: var(--muted); font-size: 11px; flex: 0 0 auto; }
.item-detail { flex: 0 0 100%; display: none; flex-direction: column; gap: 4px; border-top: 1px dashed var(--line); padding-top: 7px; }
.item.open .item-detail { display: flex; }
.detail-line { display: flex; gap: 10px; align-items: flex-start; }
.detail-label { flex: 0 0 84px; color: var(--muted); font-size: 12px; }
.detail-value { flex: 1; min-width: 0; font-size: 12px; word-break: break-all; }
.item-main { display: grid; gap: 2px; flex: 1 1 200px; min-width: 0; }
/* 标题与副标题都收成一行：整齐的行高比多露半句主诉更好扫读，全文本来就在
   展开区里，点一下就能看到。展开后放开，避免长主诉被自己省略掉。 */
.item-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item-sub { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item.open .item-title, .item.open .item-sub { white-space: normal; overflow: visible; }
.item-group { margin: 10px 0 0; color: var(--muted); font-size: 11px; font-weight: 600; letter-spacing: .04em; }
.item-group:first-child { margin-top: 0; }
.item-actions { display: flex; gap: 6px; flex: 0 0 auto; align-items: center; }
/* 行内按钮做够 28px 高：原来 4px 上下的胶囊在桌面端是「点三次才中一次」的靶子 */
.item-action { display: inline-flex; align-items: center; min-height: 28px; background: transparent; color: var(--accent); border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--line)); border-radius: 999px; padding: 0 11px; font-size: 12px; line-height: 1; cursor: pointer; }
.item-action:hover { background: color-mix(in srgb, var(--accent) 14%, transparent); border-color: var(--accent); }
.item-action:active { background: color-mix(in srgb, var(--accent) 22%, transparent); }
/* 删除这类不可撤回的动作不跟别的按钮同色：三个同款胶囊并排，最危险的那个反而最顺手。 */
.item-action.danger { color: var(--muted); border-color: var(--line); }
.item-action.danger:hover { color: #f2695f; border-color: #f2695f; background: color-mix(in srgb, #f2695f 12%, transparent); }
.search { display: flex; gap: 6px; margin: 2px 0 0; }
.filter-note { color: var(--muted); font-size: 12px; }
.filter-note strong { color: var(--accent); font-weight: 600; }
.search-input { box-sizing: border-box; flex: 1; min-height: 34px; padding: 0 12px; border-radius: var(--radius-sm, 8px); border: 1px solid var(--line); background: var(--panel); color: var(--text); font-size: 13px; }
.search-clear { background: var(--panel); color: var(--muted); border: 1px solid var(--line); border-radius: 8px; padding: 0 12px; font-size: 15px; cursor: pointer; }
.load-more { margin-top: 10px; width: 100%; background: var(--panel); color: var(--accent); border: 1px dashed var(--line); border-radius: 10px; padding: 9px 12px; font: inherit; font-size: 13px; cursor: pointer; }
.load-more:hover { border-color: var(--accent); }
.load-more:disabled { opacity: .6; cursor: default; }
/* 金额/异常项数做成徽章：右侧一串裸文字挨着行内按钮时，看不出哪个是数据、
   哪个是能点的东西。 */
.item-amount { font-variant-numeric: tabular-nums; font-size: 12px; padding: 2px 9px; border-radius: 999px; background: color-mix(in srgb, var(--line) 60%, transparent); color: var(--muted); white-space: nowrap; }
.item.out .item-amount { color: var(--warn); background: color-mix(in srgb, var(--warn) 16%, transparent); }
.item.in .item-amount { color: var(--ok); background: color-mix(in srgb, var(--ok) 16%, transparent); }
.metric-value.in { color: var(--ok); }
.metric-value.out { color: var(--warn); }
.metric-value.adjust { color: var(--accent); }
.empty { background: var(--panel); border: 1px dashed var(--line); border-radius: 12px; padding: 22px; text-align: center; display: grid; gap: 6px; color: var(--muted); }
.hint { color: var(--warn); font-size: 13px; }
/* 吸底而不是固定在视口：短列表时它就是普通的一行按钮，长列表滚动时
   才浮在底部，省掉「滚到底才能登记」那一步。 */
.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; position: sticky; bottom: 0; padding: 10px 0 12px; margin: 0 -2px; background: var(--bg); border-top: 1px solid var(--line); z-index: 2; }
.actions button { background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: 10px; padding: 9px 14px; cursor: pointer; transition: border-color .12s ease, background-color .12s ease; }
.actions button:hover { border-color: var(--accent); }
.actions button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.actions button.primary:hover { background: color-mix(in srgb, var(--accent) 88%, #fff); }
/* 维护类动作（新增/停用病种）用得少：给文字按钮的皮肤，主入口才留实心。 */
.actions button.ghost { background: transparent; border-color: transparent; color: var(--muted); padding: 9px 10px; }
.actions button.ghost:hover { color: var(--text); background: var(--panel); border-color: var(--line); }
/* 两组各自 flex：登记入口在左、维护动作在右。折行时靠的是 margin-left: auto
   而不是 justify-content，第二行只有维护组，auto 让它整组右对齐。 */
.actions-main { display: flex; flex-wrap: wrap; gap: 8px; }
.actions-more { display: flex; flex-wrap: wrap; gap: 4px; margin-left: auto; }
@media (max-width: 430px) {
  .actions { gap: 6px; padding: 8px 0 9px; }
  .actions button { padding: 8px 11px; font-size: 13px; }
  /* 手机上主入口各占半行：等宽铺满比「两个按钮缩在左边」好按，也不用瞄。 */
  .actions-main { width: 100%; flex: 1 1 100%; }
  .actions-main button { flex: 1 1 0; justify-content: center; display: inline-flex; align-items: center; }
  .actions-more { width: 100%; justify-content: flex-end; margin-left: 0; }
  /* 维护动作在手机上是偶尔点一次的：压成一行文字高，少占一屏里最贵的位置。 */
  .actions button.ghost { padding: 6px 8px; font-size: 12px; }
  .item-actions { gap: 5px; }
  .item-action { padding: 0 9px; }
}
footer { color: var(--muted); font-size: 12px; text-align: center; padding: 4px 0 10px; flex: none; }
/* z-index 必须高于吸底动作条（2）：否则弹层打开时动作条浮在遮罩之上，
   正好压在表单中段，看着像表单被挖了一块。 */
.sheet { position: fixed; inset: 0; background: rgba(0,0,0,.45); display: none; align-items: flex-end; justify-content: center; z-index: 20; }
.sheet.open { display: flex; }
/* 上内边距交给 sheet-head 自己：卡片内部要滚动，标题得贴着容器顶边吸住，
   否则焦点跳到下方字段时标题被滚走，用户看不出自己在填哪张表。 */
.sheet-card { background: var(--panel); width: 100%; max-width: 520px; border-radius: 16px 16px 0 0; padding: 0 20px 20px; display: grid; gap: 14px; max-height: 86vh; overflow: auto; box-shadow: 0 -12px 40px rgba(0,0,0,.28); }
.sheet-head { display: flex; align-items: center; gap: 10px; position: sticky; top: 0; z-index: 2; background: var(--panel); padding: 18px 0 10px; border-bottom: 1px solid var(--line); }
.sheet-head h2 { font-size: 15px; margin: 0; flex: 1; }
.sheet-head button { background: transparent; border: 0; color: var(--muted); font-size: 18px; cursor: pointer; }
form { display: grid; gap: 10px; }
.field { display: grid; gap: 5px; }
.field-label { font-size: 12px; color: var(--muted); }
.field-hint { font-size: 11px; color: var(--muted); }
.field input, .field select, .field textarea { background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; font: inherit; }
.field-image { display: grid; gap: 6px; justify-items: start; }
/* file input 不要输入框皮肤：它自带系统按钮，再套 padding 会和「处理中…」错位 */
.field input.image-picker { background: transparent; border: 0; padding: 0; font-size: 12px; color: var(--text); max-width: 100%; }
/* 报告单多为竖图，限高比限宽更能保住一屏内的可读性；object-fit 不裁切 */
.field .image-preview { max-width: 100%; max-height: 240px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); object-fit: contain; }
button.primary { background: var(--accent); color: #fff; border: 0; border-radius: 10px; padding: 10px 14px; cursor: pointer; font: inherit; }
#sheet-status, #status { color: var(--warn); font-size: 12px; min-height: 16px; }
`

/**
 * 渲染一份 mini 宿主页。spec 里的文案全部转义后再写进 HTML，数据侧则完全
 * 交给上面的脚本用 textContent 落 DOM。
 */
export function renderMiniHostPage(spec: AppSpec): string {
  // scope=row 的动作只作行内按钮：它们的记录标识来自行级预填，
  // 摆在页面底部只会被点开一次再报「缺少记录标识」。
  // 第一个动作给主按钮皮肤：应用把最常用的入口写在第一位（拍报告单登记、
  // 新增记录），几个同款灰按钮并排等于让用户每次现找。
  const buttons = spec.actions.filter((action) => action.scope !== 'row');
  // 前两个是最常用的登记入口，第三个起是病种维护这类低频动作：
  // 四个同款灰按钮并排时，用户每次都得现找哪个是常用的那个。
  const mainButtons = buttons
    .slice(0, 2)
    .map(
      (action, index) =>
        `<button type="button" class="${index === 0 ? 'primary' : ''}" data-action-id="${escapeHtml(action.id)}">${escapeHtml(action.label)}</button>`,
    )
    .join('');
  const moreButtons = buttons
    .slice(2)
    .map(
      (action) =>
        `<button type="button" class="ghost" data-action-id="${escapeHtml(action.id)}">${escapeHtml(action.label)}</button>`,
    )
    .join('');
  const actions =
    `<div class="actions-main">${mainButtons}</div>` +
    (moreButtons ? `<div class="actions-more">${moreButtons}</div>` : '');
  // 只把动作的字段定义交给页面；路由与 home 一并给出，页面据此发请求。
  const payload = {
    id: spec.id,
    title: spec.title,
    home: spec.home,
    actions: spec.actions.map((action) => ({
      id: action.id,
      label: action.label,
      route: action.route,
      method: action.method,
      confirm: action.confirm,
      requestId: action.requestId,
      scope: action.scope,
      fields: action.fields,
    })),
  }
  return [
    '<!doctype html>',
    '<html lang="zh-CN"><head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${escapeHtml(spec.title)}</title>`,
    `<style>${HOST_STYLE}</style>`,
    '</head><body>',
    '<header>',
    appLogoHtml(spec),
    `<h1>${escapeHtml(spec.title)}</h1>`,
    '<span class="tag">小程序</span>',
    '<div class="spacer"></div>',
    '<button type="button" id="refresh">刷新</button>',
    '</header>',
    '<main>',
    '<div id="home"></div>',
    `<div class="actions">${actions}</div>`,
    '<div id="status"></div>',
    '<footer>最后更新 <span id="updated">—</span></footer>',
    '</main>',
    '<div class="sheet" id="sheet">',
    '<div class="sheet-card">',
    '<div class="sheet-head"><h2 id="sheet-title"></h2><button type="button" data-close="sheet" aria-label="关闭">×</button></div>',
    '<form id="sheet-form"></form>',
    '<div id="sheet-status"></div>',
    '</div>',
    '</div>',
    `<script>window.__PILOT_APP_SPEC__ = ${jsonForScript(payload)};</script>`,
    `<script>${HOST_SCRIPT}</script>`,
    '</body></html>',
  ].join('\n')
}

/**
 * 给自带 HTML 的应用注入一小段引导脚本：页面从 `location.search` 拿票据，
 * 再通过 `/call` 调插件路由。不改写页面本身的结构，只插在 </head> 前。
 */
export function injectWebBridge(html: string, ticket: string): string {
  const script = `<script>window.PILOT_APP=${jsonForScript({ token: ticket })};</script>`
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${script}</head>`)
  return `${script}${html}`
}
