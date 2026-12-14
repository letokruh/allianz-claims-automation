#!/usr/bin/env node
/*
 * Keep the portal session alive between runs: every 4 minutes, reload the Allianz tab if it is
 * on any page except an open claim form (claim-submission/…), which is left alone so this can run
 * next to intake.js. A claim detail page counts as idle: leaving one alone let the session expire.
 *   node bin/keepalive.js            (Ctrl-C to stop; prints LOGGED_OUT if the session dropped)
 */
const C = require('../lib/config');
const portal = require('../lib/portal');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const IDLE = { test: u => /allianzcare\.com/.test(u) && !/claim-submission|login/.test(u) };

(async () => {
  const cfg = C.load();
  for (;;) {
    try {
      const browser = await portal.connect(cfg);
      const page = await portal.getPage(browser);
      const url = page ? page.url() : 'no Allianz tab';
      if (page && IDLE.test(url)) await page.reload({ timeout: 30000 }).catch(() => {});
      const now = page ? page.url() : url;
      console.log(new Date().toISOString(), page && IDLE.test(url) ? 'reloaded' : 'left alone', now,
        page && !(await portal.isLoggedIn(page)) ? 'LOGGED_OUT' : '');
      await browser.close(); // detaches; the browser keeps running
    } catch (e) { console.log(new Date().toISOString(), 'error', e.message.split('\n')[0]); }
    await sleep(240000);
  }
})();
