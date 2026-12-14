// Optional browser regression against the synthetic ManagementTests servers.
const { chromium } = require(process.env.QI_TEST_PLAYWRIGHT);
const { readFileSync } = require("node:fs");
const assert = require("node:assert/strict");
const [direct, proxy, token, tmp] = JSON.parse(readFileSync(0, "utf8"));
(async () => {
  const browser = await chromium.launch({channel: "chrome", headless: true});
  try {
    for (const port of [direct, proxy]) {
      const page = await browser.newPage({viewport: {width: port === proxy ? 1200 : 390, height: 900}});
      const errors = [];
      page.on("pageerror", e => errors.push(e.message));
      page.on("dialog", d => d.accept());
      page.setDefaultTimeout(6000);
      await page.goto("http://127.0.0.1:" + port + "/" + (port === proxy ? "#space" : ""));
      const lib = page.locator("#qi-library");
      const click = name => lib.getByRole("button", {name, exact:true}).click();
      const wait = text => lib.getByText(text, {exact:false}).first().waitFor();
      await lib.getByLabel("资料管理凭证").fill(token);
      await click("解锁资料库");
      await wait("仅本人可见");
      await click("知识空间");
      await lib.getByLabel("新空间名称").fill("甲项目");
      await click("新建空间");
      await click("加入空间");
      await wait("移出空间");
      await click("工作区授权");
      await lib.getByRole("checkbox").check();
      await wait("新增　说明.md");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({path: tmp + "/" + port + ".png", fullPage:true});
      await click("保存授权");
      await wait("仍可访问");
      await click("全部取消勾选");
      await wait("失去访问");
      await click("保存授权");
      await wait("没有可访问的资料");
      await click("知识空间");
      await click("移出空间");
      await wait("加入空间");
      await click("删除空间");
      await lib.getByRole("button", {name:"删除空间"}).waitFor({state:"detached"});
      await click("锁定");
      await wait("解锁本机资料库");
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
