/*
 * The /terminal page: one focused view at a time, picked in the tab bar.
 *   Elysium   four columns: New (latest on-chain passes), Hot (HOT_RULE in
 *             src/web/data.ts), Running (TRENDING_RULE) and Safe (confirmed builders).
 *   Perps     the Hyperliquid perps calls in three columns (New, Longs, Shorts),
 *             the perps account, the record, the market and the backtest (perps.js).
 *   Agent     the key numbers, holdings and closed trades, every trade, the wallet.
 *   Builders  the verified builders (removed ones folded away).
 *   Journal   decisions, the launch feed with the pulse, the top wallets.
 * Each view (and its sub view) is deep-linkable by hash (older hashes map to
 * the right view), remembered per visitor, and loads its data only while it
 * is open. Each card is a short line that opens for the details. Unknown
 * stays "unknown". Refreshes every 12 seconds: the state and Running each
 * time, the slower lists of the open view every third time.
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const $ = (id) => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  const HOUR = 3600;
  const mcap = E.mcap;
  const known = (v) => !E.isUnknown(v);
  let state = null;
  let tick = 0;
  let backoff = 0;

  function s(tag, attrs) {
    const el = document.createElementNS(SVG, tag);
    for (const k of Object.keys(attrs || {})) el.setAttribute(k, String(attrs[k]));
    return el;
  }

  /** Joins the parts that are present with a middle dot. */
  function dots(...parts) {
    const out = [];
    for (const p of parts) {
      if (p === null || p === undefined || p === false || p === '') continue;
      if (out.length) out.push(h('span', { class: 'dot', 'aria-hidden': 'true', text: ' · ' }));
      out.push(p);
    }
    return out;
  }

  /** One compact list row: title and a muted line left, a number and a muted line right. */
  function item(title, sub, value, valueSub, links) {
    const linkList = (links || []).filter(Boolean);
    return h(
      'div',
      { class: 'li' },
      h('div', { class: 'li-main' }, h('div', { class: 'li-title' }, title), sub ? h('div', { class: 'li-sub' }, sub) : null),
      value || valueSub ? h('div', { class: 'li-side' }, value ? h('div', { class: 'li-value num' }, value) : null, valueSub ? h('div', { class: 'li-sub' }, valueSub) : null) : null,
      linkList.length ? h('div', { class: 'li-links' }, linkList) : null,
    );
  }

  function empty(box, text) {
    box.appendChild(h('p', { class: 'p-empty', text }));
  }

  /** Short age: 4m, 3h, 2d. */
  function age(sec) {
    if (E.isUnknown(sec)) return E.UNKNOWN;
    const d = Math.max(0, Math.floor(Date.now() / 1000) - Number(sec));
    if (d < 60) return 'now';
    if (d < HOUR) return Math.floor(d / 60) + 'm';
    if (d < 86400) return Math.floor(d / HOUR) + 'h';
    return Math.floor(d / 86400) + 'd';
  }

  function scoreTone(n) {
    if (typeof n !== 'number') return 'tone-muted';
    if (n >= 80) return 'tone-good';
    if (n >= 70) return 'tone-accent';
    if (n >= 40) return '';
    return 'tone-muted';
  }

  function ticker(x) {
    if (x.symbol) return '$' + x.symbol;
    if (x.name) return x.name;
    return E.shortHex(x.token, 6, 4);
  }

  /** "$1,234.50" for a USD amount, always two decimals; "unknown" when not known. */
  function dollars(v) {
    const n = Number(v);
    if (!known(v) || !Number.isFinite(n)) return E.UNKNOWN;
    return (n < 0 ? '-' : '') + '$' + Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  /** "+$4.10" / "-$4.10" with its tone; "unknown" when not known. */
  function signedUsd(v) {
    if (!known(v) || !Number.isFinite(Number(v))) return { text: E.UNKNOWN, cls: 'tone-muted' };
    const n = Number(v);
    if (Math.abs(n) < 0.005) return { text: '$0.00', cls: 'tone-muted' };
    return { text: (n > 0 ? '+' : '') + dollars(n), cls: n > 0 ? 'pos' : 'neg' };
  }

  /** "+21.4%" / "-6%"; null when not known. */
  function signedPct(v) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    const r = Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
    return { text: (r > 0 ? '+' : '') + String(r) + '%', cls: r > 0.05 ? 'pos' : r < -0.05 ? 'neg' : 'tone-muted' };
  }

  const capText = (v) => mcap(v) || E.UNKNOWN;

  // ---- chains: Elysium (Montra, traded by the agent) and Hyperliquid (signals only)

  const isHl = (x) => x && (x.chain === 'hyperevm' || x.chain === 'hypercore');
  const HL_TITLE = 'Hyperliquid: signal only, the agent does not trade this';

  function chainTag(x) {
    if (!isHl(x)) return null;
    return h('span', { class: 'chain-tag', title: (x.chainLabel || 'Hyperliquid') + '. Signal only, the agent does not trade this.', text: x.chain === 'hypercore' ? 'HL spot' : 'HyperEVM' });
  }

  /** The project's X profile as a short "X" link. */
  function xLink(url) {
    const a = E.ext(url, 'X');
    if (a) a.setAttribute('title', E.X_TITLE);
    return a;
  }

  const tag = (text, cls, title) => h('span', { class: 'tag ' + (cls || ''), title, text });

  /** The builder check in one or two words for a card; the full words in the tooltip. */
  function builderTag(b) {
    const full = E.builderText(b);
    const v = b && b.verdict;
    let text;
    if (b.listStatus === 'removed') text = E.WARN_SIGN + ' Removed';
    else if (b.listStatus === 'flagged') text = E.WARN_SIGN + ' Flagged';
    else if (v === 'none') text = 'No GitHub';
    else if (v === 'red_flag') text = E.WARN_SIGN + ' Red flag';
    else if (v === 'ok' && b.confirmation === 'unconfirmed') text = E.WARN_SIGN + ' Unconfirmed';
    else if (v === 'ok' || v === 'weak') text = (v === 'ok' ? 'Builder ' : 'Weak ') + (typeof b.score === 'number' ? b.score : '');
    else if (v === 'unknown') text = 'Builder ?';
    else text = 'Pending';
    return tag(text.trim(), 'tag-' + E.builderTone(b), full);
  }

  /** Where a scanned launch stands, for the Running cards: only a launch that did not pass is tagged loudly. */
  function stage(sg) {
    const st = sg.onchain && sg.onchain.status;
    if (sg.isSignal) return tag('Signal', 'tag-good', 'Passed on chain with a GitHub builder and no red flag');
    if (st === 'pass') return tag('Passed', 'tag-eye', 'Passed the on-chain checks, no GitHub builder');
    if (st === 'refused') return tag('Refused', 'tag-bad', 'Did not pass the on-chain checks' + (sg.why ? ': ' + E.plain(sg.why) : ''));
    if (st === 'skip') return tag('Skipped', 'tag-muted', 'Not checked yet' + (sg.why ? ': ' + E.plain(sg.why) : ''));
    return null;
  }

  // ---- cards: the short line is the summary, the details open on a tap

  /** Cards the visitor opened, kept open across refreshes. */
  const openCards = new Set();

  function card(key, cls, top, meta, side, body) {
    const d = h(
      'details',
      { class: 'cc' + (cls ? ' ' + cls : '') },
      h('summary', { class: 'cc-sum' }, h('div', { class: 'cc-main' }, top, h('div', { class: 'cc-meta' }, meta)), side),
      h('div', { class: 'cc-body' }, body),
    );
    if (openCards.has(key)) d.open = true;
    d.addEventListener('toggle', () => {
      if (d.open) openCards.add(key);
      else openCards.delete(key);
    });
    return d;
  }

  function sideNum(text, cls, label, title) {
    return h('div', { class: 'cc-side' }, h('span', { class: 'cc-x num ' + (cls || ''), title, text }), h('span', { class: 'cc-xk', text: label }));
  }

  function sgNum(label, value, cls, title) {
    return h('div', { class: 'sg-n' }, h('span', { class: 'sg-k', text: label }), h('span', { class: 'sg-v num' + (cls ? ' ' + cls : ''), title, text: value }));
  }

  function heldTokens() {
    const pos = (state && state.positions) || {};
    return new Set((pos.held || []).map((p) => String(p.token || '').toLowerCase()));
  }

  function tokenCard(col, sg, held, live) {
    const n = sg.numbers || {};
    const b = sg.builder || {};
    const onchain = sg.onchain || {};
    const score = typeof onchain.score === 'number' ? onchain.score : null;
    const launched = E.isUnknown(sg.launchedAt) ? null : Number(sg.launchedAt);
    const mult = E.multiple(n.multiple);
    const peak = E.multiple(n.peakMultiple);
    const capNow = mcap(n.marketCapNowUsd);
    const isHeld = sg.token && held.has(String(sg.token).toLowerCase());
    const name = h('div', { class: 'cc-name', title: isHl(sg) ? sg.token + ' (' + HL_TITLE + ')' : sg.token }, h('span', { class: 'cc-sym', text: ticker(sg) }), chainTag(sg));
    const meta = [
      h('span', { class: 'cc-age num', title: launched ? 'Launched ' + E.when(launched) : 'Launch time unknown', text: launched ? age(launched) : E.UNKNOWN }),
      h('span', { class: 'cc-cap num', title: capNow ? 'Market cap now, read ' + E.ago(n.mcapNowAt) : 'No fresh market cap right now', text: capNow || E.UNKNOWN }),
      col === 'running' ? stage(sg) : b.verdict || onchain.status === 'pass' ? builderTag(b) : null,
      isHeld ? tag('Held', 'tag-eye', 'The agent holds this token') : null,
      col === 'hot' && score !== null ? h('span', { class: 'cc-score num ' + scoreTone(score), title: 'On-chain score, 0 to 100', text: 'Score ' + score }) : null,
    ];
    const base = n.multipleBase === 'call' ? 'since call' : n.multipleBase === 'scan' ? 'since scan' : 'move';
    // Every column shows the multiple on the right; Hot (ranked by score) shows the score as a tag.
    const side = sideNum(mult ? mult.text : E.UNKNOWN, mult ? mult.cls : 'tone-muted', base, E.multipleTitle(n, live));
    const why = sg.why && sg.why !== E.UNKNOWN ? sg.why : null;
    const reason = b.verdict && b.verdict !== 'none' && !b.confirmText ? (b.reasons || [])[0] : null;
    const listed = b.listStatus === 'removed' || b.listStatus === 'flagged' ? h('p', { class: 'sg-why tone-' + (b.listStatus === 'removed' ? 'bad' : 'warn'), text: E.WARN_SIGN + ' ' + (b.listStatus === 'removed' ? 'Builder removed from the Builders List' : 'Builder flagged on the Builders List') + (b.listStatusReason ? ': ' + E.plain(b.listStatusReason) : '') }) : null;
    const links = [E.ext(sg.dexscreenerUrl, 'DexScreener'), E.ext(sg.montraUrl, 'Montra'), E.ext(b.githubUrl, 'GitHub'), xLink(sg.xUrl), sg.post && sg.post.telegramUrl ? E.ext(sg.post.telegramUrl, 'Telegram post') : null, sg.post && sg.post.xUrl ? E.ext(sg.post.xUrl, 'X post') : null].filter(Boolean);
    const body = [
      h(
        'div',
        { class: 'sg-nums' },
        sgNum(n.multipleBase === 'call' ? 'At call' : 'At scan', mcap(n.multipleBase === 'call' ? n.callMarketCapUsd : n.marketCapUsd) || E.UNKNOWN, null, n.multipleBase === 'call' ? 'Lowest market cap at an Elyscope call' : 'Market cap when Elyscope scanned it'),
        sgNum('Now', capNow || E.UNKNOWN, null, capNow ? 'Market cap now, read ' + E.ago(n.mcapNowAt) : 'No fresh market cap right now'),
        sgNum('Peak', peak ? peak.text : E.UNKNOWN, peak ? peak.cls : 'tone-muted', 'Highest multiple seen'),
        sgNum('Score', score === null ? E.UNKNOWN : String(score), scoreTone(score), 'On-chain score, 0 to 100'),
      ),
      sg.name && sg.name !== sg.symbol ? h('p', { class: 'sg-why muted', text: sg.name }) : null,
      b.verdict || onchain.status === 'pass' ? h('p', { class: 'sg-why' }, h('span', { class: 'sg-bld tone-' + E.builderTone(b), text: E.builderText(b) }), reason ? ': ' + E.plain(reason) : null) : null,
      !sg.isSignal && why ? h('p', { class: 'sg-why muted', text: 'On chain: ' + E.plain(why) }) : null,
      b.confirmText ? h('p', { class: 'sg-why muted', text: E.plain(b.confirmText) }) : null,
      listed,
      links.length ? h('div', { class: 'sg-links' }, links) : null,
    ];
    const fresh = launched !== null && Date.now() / 1000 - launched < HOUR;
    return card(col + ':' + sg.token, fresh ? 'fresh' : null, name, meta, side, body);
  }

  function emptyCol(box, title, text) {
    box.appendChild(h('div', { class: 'sg-empty' }, h('p', { class: 'sg-empty-title', text: title }), text ? h('p', { class: 'sg-empty-text', text }) : null));
  }

  const COL_EMPTY = {
    new: ['No potential signal yet', 'Passes with a GitHub builder show here.'],
    hot: ['No pass in the last 12 h', null],
    running: ['Nothing is running right now', null],
    safe: ['No confirmed builder right now', 'Rare on purpose.'],
    pnew: ['No open call', 'A call runs for 24 hours.'],
    longs: ['No long call', null],
    shorts: ['No short call', null],
  };

  function setCount(k, n) {
    const el = $('cnt-' + k);
    if (el) el.textContent = typeof n === 'number' && n > 0 ? String(n) : '';
  }

  /** The small live count on a browser-style tab (empty hides it). */
  function tabCount(v, n, title) {
    const el = $('tn-' + v);
    if (!el) return;
    el.textContent = typeof n === 'number' && n > 0 ? String(n) : '';
    if (title) el.setAttribute('title', title);
  }

  // ---- Elysium columns

  const COL_ROWS = { new: 30, hot: 20, running: 20, safe: 20 };
  const lists = { new: null, hot: null, running: null, safe: null, perps: null };

  function renderCol(k) {
    const src = lists[k];
    if (!src) return;
    const box = E.clear($('list-' + k));
    const list = src.signals || [];
    setCount(k, list.length);
    if (k === 'running') tabCount('elysium', list.length, 'Running now');
    if (!list.length) return emptyCol(box, COL_EMPTY[k][0], COL_EMPTY[k][1]);
    const held = heldTokens();
    for (const sg of list.slice(0, COL_ROWS[k])) box.appendChild(tokenCard(k, sg, held, src.liveMarket));
  }

  // ---- Perps columns (the rest of the perps view is drawn by perps.js)

  const P = () => window.ElyPerps || {};
  const PAST_PER_SIDE = 8;

  function perpsCard(c, done) {
    const pp = P();
    const move = pp.move || ((v) => ({ text: E.isUnknown(v) ? E.UNKNOWN : String(v), cls: '' }));
    const px = pp.px || ((v) => String(v));
    const side = pp.sideTag ? pp.sideTag(c.side) : h('span', { text: c.side });
    const m = move(done ? c.move24hPct : c.moveNowPct);
    const name = h('div', { class: 'cc-name' }, h('span', { class: 'cc-sym', text: c.coin }), side);
    const meta = [
      h('span', { class: 'cc-age num', title: 'Called ' + E.when(c.entryAt), text: age(c.entryAt) }),
      h('span', { class: 'cc-cap num', title: 'Perps score, 0 to 100' + (c.band ? ', band ' + c.band : ''), text: typeof c.score === 'number' ? 'Score ' + c.score : 'Score ' + E.UNKNOWN }),
      c.traded ? tag('Traded', 'tag-eye', 'The perps account trades this call') : tag('Signal only', 'tag-muted', 'Posted as a call, not traded'),
      done ? (c.hit === true ? tag('Hit +5%', 'tag-good') : c.hit === false ? tag('Done', 'tag-muted', 'Finished without reaching +5%') : tag('Done', 'tag-muted')) : null,
    ];
    const sideBox = sideNum(m.text, m.cls, done ? 'after 24 h' : 'since call', 'Move in the direction of the call');
    const nums = done
      ? [sgNum('Entry', px(c.entryPx), null, 'Mark price at the call'), sgNum('+1 h', move(c.move1hPct).text, move(c.move1hPct).cls), sgNum('+4 h', move(c.move4hPct).text, move(c.move4hPct).cls), sgNum('Best', move(c.bestPct).text, move(c.bestPct).cls, 'Best move within 24 hours')]
      : [sgNum('Entry', px(c.entryPx), null, 'Mark price at the call'), sgNum('Now', px(c.markNow), null, 'Mark price now'), sgNum('Best', move(c.bestPct).text, move(c.bestPct).cls, 'Best move since the call'), sgNum('Worst', move(c.worstPct).text, move(c.worstPct).cls, 'Worst move since the call')];
    const reasons = (c.reasons || []).slice(0, 6);
    const body = [h('div', { class: 'sg-nums' }, nums), reasons.length ? h('ul', { class: 'pp-reasons' }, reasons.map((r) => h('li', { text: E.plain(r) }))) : null];
    return card('perps:' + c.id + ':' + c.coin, null, name, meta, sideBox, body);
  }

  const byScore = (a, b) => (typeof b.score === 'number' ? b.score : -1) - (typeof a.score === 'number' ? a.score : -1);
  const byTime = (a, b) => Number(b.entryAt || 0) - Number(a.entryAt || 0);

  function fillPerps(k, open, past) {
    const box = E.clear($('list-' + k));
    setCount(k, open.length);
    if (!open.length && !past.length) return emptyCol(box, COL_EMPTY[k][0], COL_EMPTY[k][1]);
    for (const c of open) box.appendChild(perpsCard(c, false));
    for (const c of past) box.appendChild(perpsCard(c, true));
  }

  function renderPerpsCols() {
    const d = lists.perps;
    if (!d) return;
    const open = d.openCalls || [];
    const past = d.pastCalls || [];
    tabCount('perps', open.length, 'Open calls');
    fillPerps('pnew', open.slice().sort(byTime), []);
    for (const [k, side] of [['longs', 'long'], ['shorts', 'short']]) {
      fillPerps(k, open.filter((c) => c.side === side).sort(byScore), past.filter((c) => c.side === side).sort(byTime).slice(0, PAST_PER_SIDE));
    }
    const rec = (d.record || {}).all || {};
    const move = P().move || ((v) => ({ text: String(v), cls: '' }));
    const avg = move(rec.avg24hPct);
    const svc = d.service || {};
    const strip = E.clear($('pp-sum'));
    strip.appendChild(
      h(
        'span',
        null,
        dots(
          h('span', null, h('b', { text: rec.calls ? String(rec.calls) : '0' }), ' finished'),
          rec.calls ? h('span', { title: 'Reached +5% within 24 hours' }, h('b', { text: rec.hits + '/' + rec.calls }), ' hit +5%') : null,
          rec.calls ? h('span', null, 'avg 24 h ', h('b', { class: avg.cls, text: avg.text })) : null,
          h('span', { class: 'muted', text: svc.orders === 'live' ? 'live orders' : svc.orders === 'simulated' ? 'simulated orders' : 'order mode unknown' }),
        ),
      ),
    );
  }

  // ---- the status line

  function renderStatusLine(st) {
    E.renderStatus(st);
    const scan = st.status && st.status.scanner;
    const last = scan && !E.isUnknown(scan.lastScanAt) ? scan.lastScanAt : null;
    const t = $('watch-text');
    t.textContent = last ? 'Scan ' + E.ago(last) : 'Scan unknown';
    t.setAttribute('title', last ? (scan.live ? 'Watching new launches, last check ' : 'Scanner resting, last check ') + E.when(last) : 'Scanner status unknown');
  }

  // ---- Agent: the key numbers

  function kpi(label, value, note, cls, title) {
    return h('div', { class: 'kpi', title }, h('dt', { text: label }), h('dd', { class: 'kpi-v num' + (cls ? ' ' + cls : '') }, value), note ? h('dd', { class: 'kpi-n', text: note }) : null);
  }

  function renderKpis(st) {
    const sm = st.summary || {};
    const box = E.clear($('kpis'));
    const held = (sm.openCount || 0) + (sm.parkedCount || 0);
    tabCount('agent', held, 'Positions held');
    box.appendChild(kpi(sm.walletSimulated ? 'Test wallet' : 'Wallet', known(sm.walletUsd) ? dollars(sm.walletUsd) : E.UNKNOWN, known(sm.walletHype) ? E.hype(sm.walletHype, 3) : 'HYPE unknown', null, sm.walletSimulated ? 'Simulated' : null));
    const r = signedUsd(sm.unrealizedPnlUsd);
    const pct = signedPct(sm.unrealizedPnlPct);
    box.appendChild(kpi('Open', held ? [r.text, pct ? h('span', { class: 'kpi-pct ' + pct.cls, text: ' ' + pct.text }) : null] : '0', held ? E.plural(sm.openCount || 0, 'position') + (sm.parkedCount ? ', ' + sm.parkedCount + ' parked' : '') : 'nothing open', held ? r.cls : 'tone-muted', sm.valueEstimated ? 'Some values estimated from the market cap' : null));
    const rr = signedUsd(sm.realizedPnlUsd);
    box.appendChild(kpi('Closed', sm.closedCount ? rr.text : '0', sm.closedCount ? E.plural(sm.closedCount, 'trade') + ', ' + (sm.wins || 0) + ' won' : 'none yet', sm.closedCount ? rr.cls : 'tone-muted'));
    box.appendChild(kpi('Moonbags', String(sm.moonbagCount || 0), sm.moonbagCount ? 'worth ' + (known(sm.moonbagValueUsd) ? dollars(sm.moonbagValueUsd) : E.UNKNOWN) : 'kept after 3x', sm.moonbagCount ? null : 'tone-muted'));
  }

  // ---- Agent: holdings, one card per token held

  const STATUS = {
    open: { text: 'Open', cls: 'pill-open' },
    parked: { text: 'Parked', cls: 'pill-parked' },
    moonbag: { text: 'Profit taken + moonbag', cls: 'pill-moon' },
    closed: { text: 'Closed', cls: 'pill-closed' },
  };

  function pill(status, partly) {
    const s0 = STATUS[status] || STATUS.open;
    return h('span', { class: 'pill ' + s0.cls, text: s0.text + (partly ? ', partly sold' : '') });
  }

  /** The progress bar to the take-profit: 0x to the target, a tick at 1x (the entry price). */
  function progressBar(tp) {
    const target = typeof tp.targetMultiple === 'number' ? tp.targetMultiple : 3;
    const m = typeof tp.multiple === 'number' ? tp.multiple : null;
    const W = 300;
    const H = 8;
    const fill = tp.reached ? W : m === null ? 0 : Math.max(0, Math.min(W, (m / target) * W));
    const tone = tp.reached || (m !== null && m >= target) ? 'good' : m === null ? 'none' : m < 1 ? 'bad' : 'mid';
    const svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', class: 'tp-bar', role: 'img', 'aria-label': tp.reached ? 'Take-profit reached' : m === null ? 'Distance to the take-profit unknown' : m.toFixed(2) + 'x of ' + target + 'x' });
    svg.appendChild(s('rect', { x: 0, y: 0, width: W, height: H, rx: 4, class: 'tp-track' }));
    if (fill > 0) svg.appendChild(s('rect', { x: 0, y: 0, width: Math.max(H, fill).toFixed(1), height: H, rx: 4, class: 'tp-fill ' + tone }));
    const one = (1 / target) * W;
    svg.appendChild(s('line', { x1: one.toFixed(1), x2: one.toFixed(1), y1: 0, y2: H, class: 'tp-tick' }));
    return svg;
  }

  function progressText(tp) {
    const target = typeof tp.targetMultiple === 'number' ? tp.targetMultiple + 'x' : 'the target';
    if (tp.reached) return h('span', { class: 'pos', text: 'Took profit at ' + target });
    if (typeof tp.multiple !== 'number') return h('span', { class: 'tone-muted', text: 'Distance to ' + target + ' unknown' });
    const m = tp.multiple >= 10 ? tp.multiple.toFixed(1) : tp.multiple.toFixed(2);
    return h('span', { title: tp.basis === 'market_cap' ? 'About, from the market cap' : null }, h('b', { class: 'num', text: m + 'x' }), ' of ' + target);
  }

  function holdingCard(p) {
    const tone = typeof p.pnlPct === 'number' ? (p.pnlPct > 0.05 ? 'up' : p.pnlPct < -0.05 ? 'down' : 'flat') : 'flat';
    const r = signedUsd(p.pnlUsd);
    const pct = signedPct(p.pnlPct);
    const about = p.valueEstimated;
    const mult = E.multiple(p.multipleFromCall) || (p.multipleBase === 'scan' ? E.multiple(p.multiple) : null);
    const name = h('span', { class: 'hc-sym', title: p.token + (p.name ? ' (' + p.name + ')' : ''), text: p.symbol ? '$' + p.symbol : p.name || E.shortHex(p.token, 6, 4) });
    const notes = [];
    if (p.status === 'parked') notes.push('Parked: waits for 3x, takes no slot, never sold at a loss.');
    if (p.builderStatus === 'removed' || p.builderStatus === 'flagged') notes.push(E.WARN_SIGN + ' ' + (p.builderStatus === 'removed' ? 'Builder removed' : 'Builder flagged') + (p.builderStatusReason ? ': ' + E.plain(p.builderStatusReason) : '') + '. Not sold for it: it still waits for 3x.');
    if (p.status === 'moonbag') notes.push('Sold enough at 3x to take out the initial + 10%' + (known(p.proceedsHype) ? ' (' + E.hype(p.proceedsHype, 3) + ' back)' : '') + '. Kept ' + E.fmtDec(p.tokensLeft, 0) + ' tokens.');
    if (typeof p.copyWallets === 'number' && p.copyWallets > 0) notes.push('Copy buy: following ' + E.plural(p.copyWallets, 'top wallet') + '.');
    if (p.partlySold) notes.push('Partly sold: ' + E.hype(p.proceedsHype, 3) + ' back, counted in the result.');
    const links = [E.ext(p.dexscreenerUrl, 'DexScreener'), E.ext(p.montraUrl, 'Montra'), E.ext(p.buyTxUrl, 'Buy tx'), p.status === 'moonbag' ? E.ext(p.sellTxUrl, 'Sale tx') : null].filter(Boolean);
    return h(
      'article',
      { class: 'hcard ' + tone + (p.status === 'parked' ? ' parked' : '') },
      h('div', { class: 'hc-top' }, h('div', { class: 'hc-name' }, name, pill(p.status, p.partlySold)), h('span', { class: 'hc-big num ' + r.cls, title: (about ? 'About: no price from the pool right now. ' : '') + (known(p.pnlHype) ? E.signedHype(p.pnlHype).text : '') }, r.text, pct ? h('span', { class: 'hc-pct ' + pct.cls, text: ' ' + pct.text }) : null)),
      h(
        'dl',
        { class: 'hc-grid' },
        E.fact('Bought at', capText(p.callMcapUsd), null),
        E.fact('Now', capText(p.mcapNowUsd) + (mult ? ' ' + mult.text : '')),
        E.fact('Invested', known(p.investedUsd) ? dollars(p.investedUsd) : E.hype(p.investedHype, 3)),
        E.fact(p.status === 'moonbag' ? 'Moonbag' : 'Worth' + (about ? ', about' : ''), known(p.valueUsd) ? dollars(p.valueUsd) : known(p.valueHype) ? E.hype(p.valueHype, 3) : E.UNKNOWN),
      ),
      h('div', { class: 'hc-tp' }, progressBar(p.takeProfitProgress || {}), h('span', { class: 'hc-tp-text' }, progressText(p.takeProfitProgress || {})), h('span', { class: 'hc-when', title: E.when(p.openedAt), text: age(p.openedAt) })),
      notes.map((t) => h('p', { class: 'hc-note', text: t })),
      links.length ? h('div', { class: 'hc-links' }, links) : null,
    );
  }

  function renderHoldings(st) {
    const box = E.clear($('positions'));
    const held = (st.positions && st.positions.held) || [];
    $('pos-count').textContent = held.length ? String(held.length) : '';
    if (!held.length) return empty(box, 'Nothing held right now.');
    for (const p of held) box.appendChild(holdingCard(p));
  }

  function closedRow(p) {
    const res = signedUsd(p.realizedPnlUsd);
    const pct = signedPct(p.realizedPnlPct);
    const sold = known(p.soldMcapUsd) ? capText(p.soldMcapUsd) : null;
    const moon = p.status === 'moonbag' ? 'moonbag ' + (known(p.valueUsd) ? dollars(p.valueUsd) : known(p.valueHype) ? E.hype(p.valueHype, 3) : E.UNKNOWN) : null;
    const date = p.closedAt ? new Date(p.closedAt * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : E.UNKNOWN;
    return item(
      h('span', { title: p.token, text: E.tokenLabel(null, p.symbol, p.token) }),
      dots(h('span', { class: p.oldRules ? 'old-rules' : null, title: p.oldRules ? 'Old exit rules' : null, text: p.exitReason || 'Sold' }), capText(p.callMcapUsd) + (sold ? ' → ' + sold : ''), moon),
      h('span', { class: res.cls }, res.text, pct ? h('span', { class: 'li-pct ' + pct.cls, text: ' ' + pct.text }) : null),
      date,
      [E.ext(p.sellTxUrl, 'Sale tx'), E.ext(p.dexscreenerUrl, 'DexScreener')],
    );
  }

  function renderClosed(st) {
    const box = E.clear($('closed'));
    const list = (st.positions && st.positions.closed) || [];
    const sm = st.summary || {};
    $('closed-count').textContent = list.length ? (typeof sm.closedCount === 'number' && sm.closedCount > list.length ? list.length + ' of ' + sm.closedCount : String(list.length)) : '';
    if (!list.length) return empty(box, 'Nothing sold yet.');
    for (const p of list) box.appendChild(closedRow(p));
  }

  // ---- Agent: wallet, capital, contracts

  function renderWallet(st) {
    const a = st.agent || {};
    E.clear($('agent-addr')).appendChild(E.short(a.address, null, 8, 6));
    const ex = $('agent-explorer');
    if (a.explorerUrl) {
      ex.setAttribute('href', a.explorerUrl);
      ex.classList.remove('hidden');
    } else ex.classList.add('hidden');
    $('copy-addr').disabled = !a.address || a.address === E.UNKNOWN;
    const lim = st.limits && st.limits !== E.UNKNOWN ? st.limits : null;
    const limits = E.clear($('limits'));
    if (lim) {
      for (const t of [E.buyRulesText(lim), E.exitRulesText(lim), E.oldRulesNote(lim)]) if (t) limits.appendChild(h('p', { class: 't-limits', text: t }));
    }
  }

  function renderCapital(st) {
    const box = E.clear($('capital'));
    const c = st.capital || {};
    const hw = st.hwm || {};
    const p = st.price || {};
    box.appendChild(E.fact('Capital in', E.hype(c.inHype)));
    if (c.feeDeposits) box.appendChild(E.fact('Fees in', E.hype(c.feesInHype) + ' (' + E.plural(c.feeDeposits, 'deposit') + ')'));
    if (E.sign(c.takenOutHype) !== 0) box.appendChild(E.fact('Paid out', E.hype(c.takenOutHype)));
    if (hw.hype) box.appendChild(E.fact('High-water mark', E.hype(hw.hype) + ' (week ' + hw.week + ')'));
    box.appendChild(E.fact('HYPE price', E.usd(p.hypeUsd)));
  }

  function renderAddresses(st) {
    const box = E.clear($('addresses'));
    const a = st.addresses || {};
    const base = (st.links && st.links.explorer) || null;
    const link = (addr) => (base && !E.isUnknown(addr) ? base + '/address/' + addr : null);
    const notes = st.addressNotes || {};
    const row = (label, addr, note) => box.appendChild(h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', null, E.isUnknown(addr) && note ? h('span', { class: 'muted', text: note }) : E.short(addr, link(addr), 8, 6))));
    row('Agent wallet', a.agent);
    row('Buyback wallet', a.buyback);
    row('Running costs', a.costs, notes.costs);
    row('$ESCOPE token', a.token, notes.token);
    row('Fee splitter', a.splitter, notes.splitter);
  }

  // ---- Agent: trades and the profit chart

  function callLinks(call) {
    if (!call) return [];
    return [call.telegramUrl ? E.ext(call.telegramUrl, 'Call on Telegram') : null, call.xUrl ? E.ext(call.xUrl, 'Call on X') : null];
  }

  function renderTrades(data) {
    const box = E.clear($('trades'));
    const list = (data && data.trades) || [];
    $('trades-count').textContent = list.length ? String(list.length) : '';
    if (!list.length) return empty(box, 'No trades yet.');
    for (const t of list) {
      const buy = t.side === 'buy';
      const title = [h('span', { class: 'side ' + (buy ? 'buy' : 'sell'), text: buy ? 'Buy' : 'Sell' }), ' ', E.tokenLabel(t.name, t.symbol, t.token)];
      const at = E.isUnknown(t.sentAt) ? t.at : t.sentAt;
      const timing = buy && !E.isUnknown(t.callAt) ? h('span', { title: 'Call posted ' + E.when(t.callAt) + ', buy sent ' + E.when(at), text: 'Call ' + E.clock(t.callAt) + ', bought ' + E.clock(at) }) : E.time(at);
      const cap = mcap(t.fillMcapUsd);
      const sub = dots(timing, cap ? h('span', { title: 'Market cap at the price of this trade', text: 'at ' + cap }) : null, t.mode === 'dry_run' ? 'test trade' : null, t.status === 'failed' ? h('span', { class: 'tone-bad', text: 'failed' }) : null, t.reason || null);
      box.appendChild(item(title, sub, E.hype(t.hype), E.fmtDec(t.tokens, 2) + ' tokens', [t.txUrl ? E.ext(t.txUrl, 'Explorer') : null, ...callLinks(t.call), E.ext(t.dexscreenerUrl, 'DexScreener')]));
    }
  }

  function renderChart(st) {
    const box = E.clear($('pnl-chart'));
    const series = (st.profit && st.profit.series) || [];
    box.classList.toggle('is-empty', !series.length);
    if (!series.length || box.offsetParent === null) return;
    box.appendChild(h('div', { class: 'chart-label', text: 'Profit from closed trades, HYPE' }));
    const W = Math.max(280, Math.round(box.clientWidth) || 600);
    const H = W < 480 ? 140 : 160;
    const L = 58;
    const R = 10;
    const T = 12;
    const B = 24;
    const nowT = Number(st.generatedAt) || Math.floor(Date.now() / 1000);
    const first = Number(series[0].t);
    const pad = Math.max(1800, (nowT - first) * 0.05);
    const pts = [{ t: first - pad, v: 0, s: '0' }].concat(series.map((p) => ({ t: Number(p.t), v: Number(p.cumHype), s: String(p.cumHype) })));
    const end = pts[pts.length - 1];
    pts.push({ t: Math.max(nowT, end.t), v: end.v, s: end.s });
    const t0 = pts[0].t;
    const t1 = Math.max(pts[pts.length - 1].t, t0 + 1);
    const top = pts.reduce((m, p) => (p.v > m.v ? p : m), pts[0]);
    const bottom = pts.reduce((m, p) => (p.v < m.v ? p : m), pts[0]);
    let hi = Math.max(0, top.v);
    let lo = Math.min(0, bottom.v);
    if (hi === lo) {
      hi += 1;
      lo -= 1;
    }
    const span = hi - lo;
    hi += span * 0.1;
    lo -= span * 0.1;
    const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
    const y = (v) => T + ((hi - v) / (hi - lo)) * (H - T - B);
    const tone = end.v >= 0 ? 'pos' : 'neg';
    const svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, role: 'img', 'aria-label': 'Profit from closed trades over time, in HYPE' });
    svg.appendChild(s('line', { class: 'zero', x1: L, x2: W - R, y1: y(0), y2: y(0) }));
    let d = 'M' + x(pts[0].t).toFixed(1) + ' ' + y(pts[0].v).toFixed(1);
    for (let i = 1; i < pts.length; i++) d += ' H' + x(pts[i].t).toFixed(1) + ' V' + y(pts[i].v).toFixed(1);
    svg.appendChild(s('path', { class: 'area ' + tone, d: d + ' V' + y(0).toFixed(1) + ' H' + x(pts[0].t).toFixed(1) + ' Z' }));
    svg.appendChild(s('path', { class: 'line ' + tone, d }));
    for (let i = 1; i < pts.length - 1; i++) {
      const dot = s('circle', { class: 'pt ' + (pts[i].v - pts[i - 1].v >= 0 ? 'pos' : 'neg'), cx: x(pts[i].t), cy: y(pts[i].v), r: 3 });
      const title = s('title', {});
      title.textContent = E.when(pts[i].t) + ': ' + E.fmtDec(String(series[i - 1].pnlHype), 4) + ' HYPE, total ' + E.fmtDec(String(series[i - 1].cumHype), 4) + ' HYPE';
      dot.appendChild(title);
      svg.appendChild(dot);
    }
    const label = (text, attrs) => {
      const t = s('text', attrs);
      t.textContent = text;
      svg.appendChild(t);
    };
    const yLabels = [{ v: 0, text: '0' }];
    if (top.v > 0) yLabels.push({ v: top.v, text: E.fmtDec(top.s, 4) });
    if (bottom.v < 0) yLabels.push({ v: bottom.v, text: E.fmtDec(bottom.s, 4) });
    for (const l of yLabels) {
      const clash = l.v === 0 && yLabels.some((o) => o.v !== 0 && Math.abs(y(o.v) - y(0)) < 12);
      if (!clash) label(l.text, { x: L - 8, y: y(l.v) + 4, 'text-anchor': 'end' });
    }
    label(E.day(first), { x: x(first), y: H - 6, 'text-anchor': 'start' });
    label('now', { x: W - R, y: H - 6, 'text-anchor': 'end' });
    box.appendChild(svg);
  }

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (state) renderChart(state);
    }, 150);
  });

  // ---- Agent: settlements and burns

  const BURN_STATUS = { done: 'done', simulated: 'test run', failed: 'failed', pending: 'pending' };

  function renderBurns(data) {
    const box = E.clear($('burns'));
    const list = (data && data.burns) || [];
    $('burn-total').textContent = list.length ? E.fmtDec(data.totalBurned, 2) + ' burned' : '';
    if (!list.length) return empty(box, data && data.tokenLaunched === false ? 'Not launched yet.' : 'No buyback yet.');
    for (const b of list) {
      box.appendChild(
        item(
          b.source === 'settlement' ? 'Weekly profit buyback' : 'Fee buyback',
          dots(E.time(b.at), BURN_STATUS[b.status] || E.plain(String(b.status).replace(/_/g, ' ')), b.note ? E.plain(b.note) : null),
          E.fmtDec(b.tokensBurned, 2) + ' $ESCOPE',
          'for ' + E.hype(b.hypeIn),
          [b.swapTxUrl ? E.ext(b.swapTxUrl, 'Buy tx') : null, b.burnTxUrl ? E.ext(b.burnTxUrl, 'Burn tx') : null],
        ),
      );
    }
  }

  const SETTLE_STATUS = { done: 'paid out', rolled: 'rolled to next week', skipped: 'skipped', failed: 'failed', pending_approval: 'waiting for approval', expired: 'expired, nothing paid' };

  function renderSettlements(data) {
    const box = E.clear($('settlements'));
    const list = (data && data.settlements) || [];
    if (!list.length) return empty(box, 'No settlement yet.');
    for (const x of list) {
      const profit = E.signedHype(x.profitHype);
      const paid = x.status !== 'rolled' && x.status !== 'skipped' && x.status !== 'failed';
      const r = item(
        'Week ' + x.week,
        dots(SETTLE_STATUS[x.status] || E.plain(String(x.status).replace(/_/g, ' ')), x.reason ? E.plain(x.reason) : null),
        h('span', { class: profit.cls, text: profit.text }),
        'Wallet ' + E.hype(x.walletValueHype),
        (x.txs || []).map((t) => E.ext(t.url, t.label ? t.label.charAt(0).toUpperCase() + t.label.slice(1) : 'Transaction')),
      );
      if (paid) r.insertBefore(h('dl', { class: 'facts compact' }, E.fact('Burn', E.hype(x.buybackHype)), E.fact('Costs', E.hype(x.costsHype)), E.fact('Stays', E.hype(x.staysHype))), r.querySelector('.li-links'));
      box.appendChild(r);
    }
  }

  // ---- Builders

  function renderBuilders(data) {
    const box = E.clear($('builders'));
    const list = (data && data.builders) || [];
    const verified = list.filter((b) => b.status !== 'removed');
    const removed = list.filter((b) => b.status === 'removed');
    $('builders-count').textContent = verified.length ? String(verified.length) : '';
    tabCount('builders', verified.length, 'Verified builders');
    const row = (b) => {
      const repo = b.githubUrl ? b.githubUrl.replace(/^https:\/\/github\.com\//, '') : null;
      const status =
        b.status === 'removed'
          ? h('span', { class: 'tone-bad', title: b.statusReason ? E.plain(b.statusReason) : null, text: E.WARN_SIGN + ' Removed' })
          : b.status === 'flagged'
            ? h('span', { class: 'tone-warn', title: b.statusReason ? E.plain(b.statusReason) : null, text: E.WARN_SIGN + ' Flagged' })
            : h('span', { class: 'tone-good', text: 'Active' });
      const r = item(E.tokenLabel(b.name, b.symbol, b.token), dots(status, repo), 'Builder ' + b.builderScore, 'On-chain ' + b.onchainScore, [E.ext(b.githubUrl, 'GitHub'), E.ext(b.dexscreenerUrl, 'DexScreener'), E.ext(b.montraUrl, 'Montra')]);
      if (b.evidence && b.evidence !== E.UNKNOWN) r.setAttribute('title', E.plain(b.evidence));
      return r;
    };
    if (!verified.length) empty(box, 'No verified builder right now.');
    for (const b of verified.slice(0, 20)) box.appendChild(row(b));
    if (removed.length) {
      const d = h('details', { class: 'mini removed-builders' }, h('summary', { text: 'Removed (' + removed.length + ')' }));
      for (const b of removed.slice(0, 20)) d.appendChild(row(b));
      box.appendChild(d);
    }
  }

  // ---- Journal: decisions, top wallets

  /** The scanner's last hour in one line, above the journal (the journal itself has every decision). */
  function renderActivity(data) {
    const box = E.clear($('activity'));
    const line = E.scannerLine(data && data.scanner);
    if (line) box.appendChild(h('span', { text: line.textContent }));
  }

  const JOURNAL_TONE = { bought: 'tone-good', buy_sent: 'tone-good', sold: 'tone-eye', holding: 'tone-accent', planned: 'tone-warn', not_bought: 'tone-muted', waiting: 'tone-muted', buy_failed: 'tone-bad', sale_not_sent: 'tone-bad', stopped: 'tone-bad', builders: 'tone-warn' };

  function renderDecisions(data) {
    const box = E.clear($('decisions'));
    const list = (data && data.decisions) || [];
    if (!list.length) return empty(box, 'The journal is empty so far.');
    for (const d of list) {
      const title = [h('span', { class: JOURNAL_TONE[d.kind] || 'tone-muted', text: d.label || E.UNKNOWN }), ' ', d.token ? E.tokenLabel(d.name, d.symbol, d.token) : 'agent'];
      const sub = dots(d.text && d.text !== E.UNKNOWN ? d.text : null, d.oldRules ? h('span', { class: 'old-rules', text: 'old exit rules' }) : null, d.mode === 'dry_run' ? 'test mode' : null);
      const size = d.kind === 'bought' && d.sizeHype ? E.hype(d.sizeHype) : null;
      box.appendChild(item(title, sub, size, E.time(d.at), [d.txUrl ? E.ext(d.txUrl, 'Explorer') : null]));
    }
  }

  function renderTopWallets(data) {
    const box = E.clear($('top-wallets'));
    const list = (data && data.wallets) || [];
    const ct = data && data.copyTrade;
    const sub = $('topw-sub');
    sub.textContent = ct ? (ct.enabled ? 'Copy buys on' : 'Tracked only') : '';
    sub.setAttribute(
      'title',
      ct ? (ct.enabled ? 'Copy buys: ' + ct.sizeUsd + ' USD when ' + ct.minWallets + (ct.minWallets === 1 ? ' of them buys' : ' of them buy') + ' a passing launch, under the same limits.' : 'Copy buys are off: nothing is bought from this list.') + ' Ranked on 7 days of Montra trades by realized profit, win rate and early 3x entries; creators, snipers and bots left out.' : '',
    );
    if (!list.length) return empty(box, 'No ranking yet. Rebuilt every hour.');
    for (const w of list.slice(0, 10)) {
      const pnl = typeof w.pnlHype === 'number' ? (w.pnlHype >= 0 ? '+' : '') + w.pnlHype.toFixed(2) + ' HYPE' : E.UNKNOWN;
      const sub2 = dots(w.winRatePct + '% wins of ' + w.closedTrips, w.tokens + ' tokens', w.x3Entries + ' early 3x');
      box.appendChild(item(['#' + w.rank + ' ', h('span', { class: 'wallet-addr', title: w.wallet, text: E.shortHex(w.wallet, 6, 4) })], sub2, pnl, 'score ' + w.score, [E.ext(w.url, 'Explorer')]));
    }
  }

  // ---- Journal: the launch pulse and the launch feed

  function headCount(value, label) {
    return h('div', { class: 'hc' }, h('dt', { text: label }), h('dd', { class: 'num', text: value }));
  }

  function windowHours(p) {
    return typeof p.windowSec === 'number' && p.windowSec > 0 ? Math.min(24, p.windowSec / HOUR) : 24;
  }

  function heat(p) {
    const avg = p.launches24h / Math.max(1, windowHours(p));
    if (p.launches1h >= Math.max(3, avg * 1.4)) return { label: 'Busy', cls: 'busy' };
    if (p.launches1h >= avg * 0.6 && p.launches1h > 0) return { label: 'Steady', cls: 'steady' };
    return { label: 'Quiet', cls: 'quiet' };
  }

  function renderPulse(p) {
    const bars = E.clear($('pulse-bars'));
    const facts = E.clear($('pulse-facts'));
    if (!p || !Array.isArray(p.hourly)) return;
    const ht = heat(p);
    $('pulse-1h').textContent = E.int(p.launches1h);
    $('pulse-heat').textContent = ht.label;
    $('pulse-heat').className = 't-heat ' + ht.cls;
    $('pulse-dot').className = 'heat ' + ht.cls;
    const hrs = windowHours(p);
    const win = hrs >= 23.95 ? '24 h' : (hrs < 10 ? Math.round(hrs * 10) / 10 : Math.round(hrs)) + ' h';
    facts.appendChild(headCount(E.int(p.launches24h), 'launches, ' + win));
    facts.appendChild(headCount(E.int(p.passed24h), 'passed, ' + win));
    facts.appendChild(headCount(E.isUnknown(p.lastLaunchAt) ? E.UNKNOWN : E.ago(p.lastLaunchAt), 'last launch'));
    const n = p.hourly.length;
    const W = 480;
    const H = 36;
    const gap = 3;
    const bw = (W - gap * (n - 1)) / n;
    const max = Math.max(1, ...p.hourly.map((x) => (typeof x.launches === 'number' ? x.launches : 0)));
    const svg = s('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', role: 'img', 'aria-label': 'New launches per hour, last 24 hours' });
    p.hourly.forEach((x, i) => {
      const hour = new Date(x.start * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      const t = s('title', {});
      if (typeof x.launches !== 'number') {
        const u = s('rect', { x: (i * (bw + gap) + 0.5).toFixed(2), y: H - 3.5, width: Math.max(1, bw - 1).toFixed(2), height: 3, rx: 1.5, class: 'bar unknown' });
        t.textContent = hour + ', unknown: before the watcher started';
        u.appendChild(t);
        svg.appendChild(u);
        return;
      }
      const bh = Math.max(2, Math.round((x.launches / max) * H));
      const r = s('rect', { x: (i * (bw + gap)).toFixed(2), y: H - bh, width: bw.toFixed(2), height: bh, rx: 1.5, class: i === n - 1 ? 'bar now' : x.launches === max && max > 1 ? 'bar peak' : 'bar' });
      t.textContent = hour + ', ' + E.plural(x.launches, 'launch', 'launches');
      r.appendChild(t);
      svg.appendChild(r);
    });
    bars.appendChild(svg);
    bars.appendChild(h('div', { class: 't-bars-axis' }, h('span', { text: '24 h ago' }), h('span', { text: 'now' })));
  }

  let feedTab = 'all';
  let feedChain = 'all';
  let query = '';
  let expanded = false;
  const FIRST_ROWS = 20;
  const feeds = { all: null, signal: null, pass: null };

  function inChain(x) {
    if (feedChain === 'hyperliquid') return isHl(x);
    if (feedChain === 'elysium') return !isHl(x);
    return true;
  }

  function countsFor(d) {
    if (!d) return null;
    const cc = d.chainCounts;
    if (!cc) return d.counts || null;
    if (feedChain === 'elysium') return cc.elysium;
    if (feedChain === 'hyperliquid') return cc.hyperliquid;
    const out = {};
    for (const k of Object.keys(cc.elysium || {})) out[k] = (Number(cc.elysium[k]) || 0) + (Number((cc.hyperliquid || {})[k]) || 0);
    return out;
  }

  function scanStatus(sg) {
    const st = sg.onchain && sg.onchain.status;
    const v = sg.builder && sg.builder.verdict;
    if (sg.isSignal && v === 'ok' && sg.builder.confirmation === 'unconfirmed') return { text: 'Signal, unconfirmed', cls: 'st-warn' };
    if (sg.isSignal) return { text: 'Signal', cls: 'st-signal' };
    if (st === 'pass') {
      if (sg.builder && sg.builder.listStatus === 'removed') return { text: 'Builder removed', cls: 'st-bad' };
      if (v === 'red_flag') return { text: 'Red flag', cls: 'st-bad' };
      if (!v) return { text: 'Builder pending', cls: 'st-pass' };
      return { text: 'Passed, no GitHub', cls: 'st-pass' };
    }
    if (st === 'refused') return { text: 'Refused', cls: 'st-bad' };
    if (st === 'skip') return { text: 'Skipped', cls: 'st-muted' };
    return { text: 'Unknown', cls: 'st-muted' };
  }

  function builderCell(sg) {
    const b = sg.builder || {};
    const st = sg.onchain && sg.onchain.status;
    if (!b.verdict && st !== 'pass') return h('span', { class: 'tone-muted', text: 'not checked' });
    return h('span', { class: 'tone-' + E.builderTone(b), text: E.builderText(b).replace(/^Builder /, '') });
  }

  function liveMarket() {
    const f = feeds.all || feeds.signal || feeds.pass;
    return f ? f.liveMarket : null;
  }

  function feedRow(sg) {
    const st = scanStatus(sg);
    const onchain = sg.onchain || {};
    const score = typeof onchain.score === 'number' ? onchain.score : null;
    const launched = E.isUnknown(sg.launchedAt) ? null : Number(sg.launchedAt);
    const fresh = launched !== null && Date.now() / 1000 - launched < HOUR;
    const n = sg.numbers || {};
    const cap = mcap(n.marketCapUsd);
    const capNow = mcap(n.marketCapNowUsd);
    const mult = E.multiple(n.multiple);
    const name = h('div', { class: 'tk' }, h('span', { class: 'tk-sym', text: ticker(sg) }), chainTag(sg));
    name.setAttribute('title', (sg.name ? sg.name + ', ' : '') + sg.token + (isHl(sg) ? ' (' + HL_TITLE + ')' : ''));
    const links = [E.ext(sg.dexscreenerUrl, 'DexScreener'), E.ext(sg.montraUrl, 'Montra'), E.ext(sg.builder && sg.builder.githubUrl, 'GitHub'), xLink(sg.xUrl)].filter(Boolean);
    const why = sg.why && sg.why !== E.UNKNOWN ? sg.why : null;
    return h(
      'tr',
      { class: fresh ? 'fresh' : null },
      h('td', { class: 'c-tok' }, name),
      h('td', { class: 'c-age num', 'data-label': 'Age', title: launched ? 'Launched ' + E.when(launched) : 'Launch time unknown' }, launched ? age(launched) : E.UNKNOWN),
      h('td', { class: 'c-cap num r', 'data-label': 'At scan' }, cap || E.UNKNOWN),
      h('td', { class: 'c-now num r', 'data-label': 'Now', title: capNow ? 'Read ' + E.ago(n.mcapNowAt) : 'No fresh market cap right now' }, capNow || E.UNKNOWN),
      h('td', { class: 'c-mult num r ' + (mult ? mult.cls : 'tone-muted'), 'data-label': 'x', title: E.multipleTitle(n, liveMarket()) }, mult ? mult.text : E.UNKNOWN),
      h('td', { class: 'c-score num r ' + scoreTone(score), 'data-label': 'Score' }, score === null ? E.UNKNOWN : String(score)),
      h('td', { class: 'c-bld', 'data-label': 'Builder' }, builderCell(sg)),
      h('td', { class: 'c-st' }, h('span', { class: 'st ' + st.cls, title: why ? E.plain(why) : null, text: st.text })),
      h('td', { class: 'c-links r' }, links.length ? h('div', { class: 'c-links-in' }, links) : h('span', { class: 'tone-muted', text: 'none' })),
    );
  }

  function currentFeed() {
    const src = feedTab === 'signal' ? feeds.signal : feedTab === 'pass' ? feeds.pass : feeds.all;
    if (!src) return null;
    let list = (src.signals || []).filter(inChain);
    if (feedTab === 'refused') list = list.filter((x) => x.onchain && x.onchain.status === 'refused');
    if (feedTab === 'skip') list = list.filter((x) => x.onchain && x.onchain.status === 'skip');
    if (query) {
      const q = query.toLowerCase();
      list = list.filter((x) => [x.name, x.symbol, x.token].some((v) => typeof v === 'string' && v.toLowerCase().includes(q)));
    }
    return list;
  }

  const FEED_EMPTY = { all: 'Nothing scanned yet.', signal: 'No signals yet.', pass: 'No pass yet.', refused: 'No refused launch among the latest 100.', skip: 'No skipped launch among the latest 100.' };

  function renderFeed() {
    const body = E.clear($('feed'));
    const list = currentFeed();
    const note = $('feed-note');
    const counts = countsFor(feeds.all);
    if (!list) {
      note.textContent = 'Loading';
      return;
    }
    E.clear(note);
    if (counts) {
      note.appendChild(
        h(
          'span',
          { class: 'num' },
          dots(
            h('span', null, h('b', { text: E.int(counts.scanned) }), ' scanned'),
            h('span', null, h('b', { text: E.int(counts.passed) }), ' passed'),
            h('span', null, h('b', { class: 'tone-accent', text: E.int(counts.signals) }), ' signals'),
            feedChain === 'hyperliquid' ? h('span', { class: 'muted', text: 'signal only, not traded' }) : null,
          ),
        ),
      );
    }
    if (!list.length) {
      body.appendChild(h('tr', { class: 'none' }, h('td', { colspan: '9', text: query ? 'Nothing matches your search.' : FEED_EMPTY[feedTab] })));
      return;
    }
    const shown = expanded || query ? list : list.slice(0, FIRST_ROWS);
    for (const sg of shown) body.appendChild(feedRow(sg));
    if (shown.length < list.length) {
      const more = h('button', { type: 'button', class: 't-more', text: 'Show all ' + list.length });
      more.addEventListener('click', () => {
        expanded = true;
        renderFeed();
      });
      body.appendChild(h('tr', { class: 'more' }, h('td', { colspan: '9' }, more)));
    }
  }

  // ---- views, sub views and column pickers

  const VIEWS = ['elysium', 'signals', 'perps', 'agent', 'builders', 'journal'];
  const SUBS = { perps: ['calls', 'account', 'record', 'market', 'backtest'], agent: ['positions', 'trades', 'wallet'], journal: ['decisions', 'launches', 'wallets'] };
  /** Every hash the page answers to: a view, maybe a sub view and a column. Older names keep working. */
  const HASH = {
    elysium: { v: 'elysium' },
    signals: { v: 'signals', status: 'signal' },
    passes: { v: 'signals', status: 'pass' },
    scans: { v: 'signals', status: 'all' },
    new: { v: 'elysium', col: 'new' },
    hot: { v: 'elysium', col: 'hot' },
    trending: { v: 'elysium', col: 'running' },
    running: { v: 'elysium', col: 'running' },
    safe: { v: 'elysium', col: 'safe' },
    about: { v: 'elysium' },
    perps: { v: 'perps', sub: 'calls' },
    'hyperliquid-perps': { v: 'perps', sub: 'calls' },
    calls: { v: 'perps', sub: 'calls' },
    longs: { v: 'perps', sub: 'calls', col: 'longs' },
    shorts: { v: 'perps', sub: 'calls', col: 'shorts' },
    account: { v: 'perps', sub: 'account' },
    record: { v: 'perps', sub: 'record' },
    market: { v: 'perps', sub: 'market' },
    liquidations: { v: 'perps', sub: 'market' },
    whales: { v: 'perps', sub: 'market' },
    backtest: { v: 'perps', sub: 'backtest' },
    agent: { v: 'agent' },
    holdings: { v: 'agent', sub: 'positions' },
    positions: { v: 'agent', sub: 'positions' },
    closed: { v: 'agent', sub: 'positions' },
    trades: { v: 'agent', sub: 'trades' },
    wallet: { v: 'agent', sub: 'wallet' },
    rules: { v: 'agent', sub: 'wallet', rules: true },
    'wallet-rules': { v: 'agent', sub: 'wallet', rules: true },
    contracts: { v: 'agent', sub: 'wallet' },
    capital: { v: 'agent', sub: 'wallet' },
    settlements: { v: 'agent', sub: 'wallet' },
    burns: { v: 'agent', sub: 'wallet' },
    builders: { v: 'builders' },
    journal: { v: 'journal' },
    decisions: { v: 'journal', sub: 'decisions' },
    activity: { v: 'journal', sub: 'decisions' },
    feed: { v: 'journal', sub: 'launches' },
    launches: { v: 'journal', sub: 'launches' },
    pulse: { v: 'journal', sub: 'launches' },
    wallets: { v: 'journal', sub: 'wallets' },
    'top-wallets': { v: 'journal', sub: 'wallets' },
  };
  const KEY_VIEW = 'elyscope.terminal.view';
  const KEY_COL = 'elyscope.terminal.col';
  let view = 'elysium';
  const sub = { perps: 'calls', agent: 'positions', journal: 'decisions' };

  function stored(key, ok) {
    try {
      const v = window.localStorage.getItem(key);
      return ok(v) ? v : null;
    } catch (e) {
      return null;
    }
  }

  function store(key, v) {
    try {
      window.localStorage.setItem(key, v);
    } catch (e) {
      /* private mode or blocked storage: simply not remembered */
    }
  }

  /** Arrow keys, Home and End move between the tabs of one tablist. */
  function keys(buttons) {
    for (const b of buttons) {
      b.addEventListener('keydown', (ev) => {
        const i = buttons.indexOf(b);
        let j = null;
        if (ev.key === 'ArrowRight') j = (i + 1) % buttons.length;
        else if (ev.key === 'ArrowLeft') j = (i - 1 + buttons.length) % buttons.length;
        else if (ev.key === 'Home') j = 0;
        else if (ev.key === 'End') j = buttons.length - 1;
        if (j === null) return;
        ev.preventDefault();
        buttons[j].focus();
        buttons[j].click();
      });
    }
  }

  function select(buttons, attr, value) {
    for (const b of buttons) {
      const on = b.getAttribute(attr) === value;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    }
  }

  const tabButtons = Array.from(document.querySelectorAll('.tab[data-view]'));

  function setView(next, opts) {
    const o = opts || {};
    view = VIEWS.includes(next) ? next : 'elysium';
    if (o.sub && SUBS[view] && SUBS[view].includes(o.sub)) sub[view] = o.sub;
    select(tabButtons, 'data-view', view);
    // On a phone the tab strip scrolls sideways: keep the open tab in sight.
    const strip = $('tabs');
    const on = $('tab-' + view);
    if (on.offsetLeft < strip.scrollLeft || on.offsetLeft + on.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = Math.max(0, on.offsetLeft - 24);
    for (const v of VIEWS) $('view-' + v).hidden = v !== view;
    if (SUBS[view]) showSub(view, sub[view]);
    if (o.col) setCol(o.col, false);
    if (o.rules) $('rules').open = true;
    if (o.save) {
      store(KEY_VIEW, view);
      const name = '#' + (SUBS[view] && sub[view] !== SUBS[view][0] ? sub[view] : view);
      if (location.hash !== name && window.history && history.replaceState) history.replaceState(null, '', name);
    }
    if (view === 'agent' && state) renderChart(state);
    loadStale();
  }

  function showSub(v, name) {
    const root = $('view-' + v);
    const btns = Array.from(root.querySelectorAll('.sub-tab'));
    select(btns, 'data-sub', name);
    for (const p of root.querySelectorAll('.pane')) p.hidden = p.getAttribute('data-sub') !== name;
  }

  for (const b of tabButtons) b.addEventListener('click', () => setView(b.getAttribute('data-view'), { save: true }));
  keys(tabButtons);
  for (const v of Object.keys(SUBS)) {
    const btns = Array.from($('view-' + v).querySelectorAll('.sub-tab'));
    for (const b of btns) b.addEventListener('click', () => setView(v, { sub: b.getAttribute('data-sub'), save: true }));
    keys(btns);
  }

  /** The column picker on a phone: one column of a group at a time. */
  function setCol(name, save) {
    for (const picker of document.querySelectorAll('.picker')) {
      const btns = Array.from(picker.querySelectorAll('.pick'));
      if (!btns.some((b) => b.getAttribute('data-col') === name)) continue;
      select(btns, 'data-col', name);
      const group = picker.nextElementSibling;
      for (const c of group.querySelectorAll('.col')) c.classList.toggle('on', c.getAttribute('data-col') === name);
      if (save && picker.closest('#view-elysium')) store(KEY_COL, name);
    }
  }

  for (const picker of document.querySelectorAll('.picker')) {
    const btns = Array.from(picker.querySelectorAll('.pick'));
    for (const b of btns) b.addEventListener('click', () => setCol(b.getAttribute('data-col'), true));
    keys(btns);
  }

  function hashName() {
    try {
      return decodeURIComponent((location.hash || '').replace(/^#/, '')).toLowerCase();
    } catch (e) {
      return '';
    }
  }

  function followHash() {
    const t = HASH[hashName()];
    if (!t) return false;
    if (t.status && window.ElySignals) window.ElySignals.setStatus(t.status);
    setView(t.v, { sub: t.sub, col: t.col, rules: t.rules });
    store(KEY_VIEW, t.v);
    return true;
  }
  window.addEventListener('hashchange', followHash);

  // ---- data: what each view needs, loaded only while it is open

  /** [path, render, fast]: fast ones refresh every 12 seconds, the others every third time. */
  const SRC = {
    running: ['/signals.json?status=trending&limit=' + COL_ROWS.running, (d) => ((lists.running = d), renderCol('running')), true],
    new: ['/signals.json?status=potential&chain=elysium&limit=' + COL_ROWS.new, (d) => ((lists.new = d), renderCol('new')), false],
    hot: ['/signals.json?status=hot&limit=' + COL_ROWS.hot, (d) => ((lists.hot = d), renderCol('hot')), false],
    safe: ['/signals.json?status=safe&limit=' + COL_ROWS.safe, (d) => ((lists.safe = d), renderCol('safe')), false],
    sigs: [() => window.ElySignals.path(), (d) => window.ElySignals.render(d), false],
    perps: ['/perps.json', (d) => ((lists.perps = d), renderPerpsCols(), window.ElyPerps && window.ElyPerps.render(d)), false],
    trades: ['/trades.json?limit=30', renderTrades, false],
    burns: ['/burns.json?limit=20', renderBurns, false],
    settlements: ['/settlements.json?limit=12', renderSettlements, false],
    builders: ['/builders.json', renderBuilders, false],
    activity: ['/activity.json?limit=1', renderActivity, false],
    decisions: ['/decisions.json?limit=25', renderDecisions, false],
    wallets: ['/wallets.json', renderTopWallets, false],
    feedAll: ['/signals.json?status=all&limit=100', (d) => ((feeds.all = d), renderFeed()), true],
    feedSignal: ['/signals.json?status=signal&limit=100', (d) => ((feeds.signal = d), renderFeed()), false],
    feedPass: ['/signals.json?status=pass&limit=100', (d) => ((feeds.pass = d), renderFeed()), false],
    pulse: ['/pulse.json', renderPulse, true],
  };
  const SLOW_MS = 36000;
  const loadedAt = {};

  function needed() {
    if (view === 'elysium') return ['running', 'new', 'hot', 'safe'];
    if (view === 'signals') return window.ElySignals ? ['sigs'] : [];
    if (view === 'perps') return ['perps'];
    if (view === 'builders') return ['builders'];
    if (view === 'agent') return sub.agent === 'trades' ? ['trades'] : sub.agent === 'wallet' ? ['burns', 'settlements'] : [];
    if (sub.journal === 'launches') return ['feedAll', 'pulse'].concat(feedTab === 'signal' ? ['feedSignal'] : feedTab === 'pass' ? ['feedPass'] : []);
    if (sub.journal === 'wallets') return ['wallets'];
    return ['activity', 'decisions'];
  }

  function load(key) {
    const [path, render] = SRC[key];
    return E.getJson(typeof path === 'function' ? path() : path).then(
      (d) => {
        loadedAt[key] = Date.now();
        render(d);
      },
      (err) => {
        if (err && err.rateLimited) backoff = 2;
        throw err;
      },
    );
  }

  function report(jobs) {
    return Promise.allSettled(jobs).then((results) => {
      const failed = results.filter((r) => r.status === 'rejected').length;
      E.setUpdated(failed === 0, failed);
    });
  }

  /** On opening a view: what it shows and has not loaded lately. */
  function loadStale() {
    const jobs = needed()
      .filter((k) => !loadedAt[k] || Date.now() - loadedAt[k] > (SRC[k][2] ? 12000 : SLOW_MS))
      .map(load);
    if (jobs.length) report(jobs);
  }

  function renderState(st) {
    state = st;
    renderStatusLine(st);
    renderKpis(st);
    renderHoldings(st);
    renderClosed(st);
    renderWallet(st);
    renderCapital(st);
    renderAddresses(st);
    if (view === 'agent') renderChart(st);
    // The Held tag on the token cards follows the holdings.
    for (const k of ['new', 'hot', 'running', 'safe']) renderCol(k);
  }

  function refresh(full) {
    const jobs = [
      E.getJson('/state.json').then(renderState, (err) => {
        if (err && err.rateLimited) backoff = 2;
        throw err;
      }),
    ];
    for (const k of needed()) if (full || SRC[k][2] || !loadedAt[k]) jobs.push(load(k));
    return report(jobs);
  }

  // ---- the launch feed tools

  for (const b of document.querySelectorAll('.seg-b[data-tab]')) {
    b.addEventListener('click', () => {
      feedTab = b.getAttribute('data-tab');
      for (const x of document.querySelectorAll('.seg-b[data-tab]')) x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      renderFeed();
      loadStale();
    });
  }
  for (const b of document.querySelectorAll('.seg-b[data-chain]')) {
    b.addEventListener('click', () => {
      feedChain = b.getAttribute('data-chain') || 'all';
      for (const x of document.querySelectorAll('.seg-b[data-chain]')) x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      renderFeed();
    });
  }
  let searchTimer = 0;
  $('feed-search').addEventListener('input', (ev) => {
    clearTimeout(searchTimer);
    const v = ev.currentTarget.value;
    searchTimer = setTimeout(() => {
      query = v.trim();
      renderFeed();
    }, 120);
  });
  $('copy-addr').addEventListener('click', (ev) => {
    const a = state && state.agent && state.agent.address;
    if (a && a !== E.UNKNOWN) E.copy(a, ev.currentTarget);
  });

  // The Signals tab: a new status loads its list at once.
  if (window.ElySignals) {
    window.ElySignals.onStatus = () => {
      loadedAt.sigs = 0;
      loadStale();
    };
  }

  // ---- start

  const savedCol = stored(KEY_COL, (v) => ['new', 'hot', 'running', 'safe'].includes(v));
  if (savedCol) setCol(savedCol, false);
  if (!followHash()) setView(stored(KEY_VIEW, (v) => VIEWS.includes(v)) || 'elysium', {});
  refresh(true);
  setInterval(() => {
    if (document.hidden) return;
    if (backoff > 0) {
      backoff -= 1;
      return;
    }
    tick += 1;
    refresh(tick % 3 === 0);
  }, 12000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh(true);
  });
})();
