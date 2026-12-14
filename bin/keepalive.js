#!/usr/bin/env node
/*
 * Keep the portal session alive between runs: every 4 minutes, reload the Allianz tab if it is
 * idle on the claims list or home page. A tab in the middle of a claim (claim-submission/…) or a
 * claim detail is left alone, so this can run next to intake.js and crawl.js.
 *   node bin/keepalive.js            (Ctrl-C to stop; prints LOGGED_OUT if the session dropped)
 */
const C = require('../lib/config');
const portal = require('../lib/portal');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const IDLE = /\/claims\/list$|\/home$/;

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
