/*
 * The Elyscope Score page: /token (a search box) and /token/0x... (one token).
 * Reads the score for the address in the URL and shows the number, the grade,
 * every part with its points and reasons, and the badge with the code to embed it.
 */
'use strict';

(function () {
  const E = window.Ely;
  const h = E.h;
  const form = document.getElementById('sc-form');
  const input = document.getElementById('sc-input');
  const msg = document.getElementById('sc-msg');
  const box = document.getElementById('sc-result');
  const ADDR = /^0x[0-9a-fA-F]{40}$/;

  const GRADE_TONE = { strong: 'good', fair: 'accent', caution: 'warn', 'high risk': 'bad', 'not enough data': 'muted' };
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  function fromUrl() {
    const m = /^\/token\/(0x[0-9a-fA-F]{40})\/?$/.exec(location.pathname);
    return m ? m[1].toLowerCase() : null;
  }

  function part(p) {
    const share = p.max > 0 ? Math.round((p.points / p.max) * 100) : 0;
    return h(
      'div',
      { class: 'sc-part' + (p.known ? '' : ' unknown') },
      h('div', { class: 'sc-part-head' }, h('b', { text: p.label }), h('span', { class: 'num', text: p.known ? p.points + ' / ' + p.max : 'not read' })),
      h('div', { class: 'sc-bar', 'aria-hidden': 'true' }, h('span', { style: null, 'data-w': String(share) })),
      p.why && p.why.length ? h('ul', { class: 'sc-why' }, p.why.map((w) => h('li', { text: E.plain(w) }))) : null,
    );
  }

  function render(d, token) {
    E.clear(box);
    const label = d.symbol ? '$' + d.symbol : d.name || E.shortHex(token, 6, 4);
    const tone = GRADE_TONE[d.grade] || 'muted';
    const badgeUrl = location.origin + '/badge/' + token + '.svg';
    const pageUrl = location.origin + '/token/' + token;
    const embed = '<a href="' + pageUrl + '"><img src="' + badgeUrl + '" alt="Elyscope Score"></a>';
    box.appendChild(
      h(
        'div',
        { class: 'sc-top' },
        h('div', null, h('h2', { id: 'sc-name', class: 'sc-name', text: label }), h('p', { class: 'sc-addr' }, E.short(token, 'https://elysium.kinetiq.xyz/explorer/address/' + token, 6, 4), ' ', E.copyButton(token))),
        h('div', { class: 'sc-big tone-' + tone }, h('span', { class: 'num sc-num', text: d.score === null ? E.UNKNOWN : String(d.score) }), h('span', { class: 'sc-grade', text: cap(d.grade) })),
      ),
    );
    box.appendChild(h('p', { class: 'sc-cov', text: 'Based on ' + d.coveragePct + '% of the checks. Parts we could not read are left out, they neither help nor hurt.' }));
    if (d.caps && d.caps.length) box.appendChild(h('p', { class: 'sc-caps tone-bad', text: E.WARN_SIGN + ' Capped: ' + d.caps.map(E.plain).join('; ') }));
    const parts = h('div', { class: 'sc-parts' }, d.parts.map(part));
    box.appendChild(parts);
    for (const s of parts.querySelectorAll('.sc-bar span')) s.style.width = s.getAttribute('data-w') + '%';
    box.appendChild(
      h(
        'details',
        { class: 'sc-embed' },
        h('summary', { text: 'Show this badge on your site' }),
        h('img', { src: '/badge/' + token + '.svg', alt: 'Elyscope Score badge', class: 'sc-badge' }),
        h('pre', { class: 'sc-code' }, h('code', { text: embed })),
        E.copyButton(embed),
      ),
    );
    box.classList.remove('hidden');
  }

  async function load(token) {
    input.value = token;
    msg.textContent = 'Checking';
    box.classList.add('hidden');
    try {
      const j = await E.getJson('/api/v1/elysium/score/' + token);
      msg.textContent = '';
      render(j.data, token);
      document.title = (j.data.symbol ? '$' + j.data.symbol + ' ' : '') + 'Elyscope Score';
    } catch (e) {
      msg.textContent = e && e.rateLimited ? 'Too many checks right now. Try again in a minute.' : /404/.test(String(e && e.message)) ? 'This is not a token on Elysium.' : 'Could not check this token right now. Try again in a minute.';
    }
  }

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const v = input.value.trim();
    if (!ADDR.test(v)) {
      msg.textContent = 'Paste a token address: 0x and 40 characters.';
      return;
    }
    const t = v.toLowerCase();
    history.pushState(null, '', '/token/' + t);
    load(t);
  });
  window.addEventListener('popstate', () => {
    const t = fromUrl();
    if (t) load(t);
  });

  const start = fromUrl();
  if (start) load(start);
  const upd = document.getElementById('updated');
  if (upd) upd.textContent = '';
})();
