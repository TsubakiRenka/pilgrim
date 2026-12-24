const { chromium } = require('playwright');
const { resolve } = require('node:path'),
  fs = require('node:fs'),
  { pathToFileURL } = require('node:url'),
  assert = require('node:assert/strict');
const base = pathToFileURL(resolve(__dirname, 'index.html')).href;
const update = process.argv.includes('--write'),
  out = resolve(__dirname, update ? 'baseline' : 'actual');
fs.mkdirSync(out, { recursive: true });
const routes = [
  'chat',
  'growth',
  'interests',
  'knowledge',
  'goals',
  'growth/diary',
  'growth/moments',
  'memories',
  'memories/experiences',
  'memories/album',
  'relationship',
  'system',
  'partners',
  'settings',
  'settings/network',
  'plugins',
  'consents',
  'settings/media',
  'audit',
  'todos',
  'guide',
];
const cases = [
  [1440, 900],
  [1024, 768],
  [768, 1024],
  [390, 844],
  [320, 667],
  [720, 450, 2],
];
const results = { browser: '', screens: 0, views: [], actions: [], errors: [], different: [] };
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || undefined,
    args: ['--num-raster-threads=1', '--disable-gpu', '--disable-dev-shm-usage', '--disable-software-rasterizer'],
  });
  results.browser = browser.version();
  try {
    for (const [width, height, scale = 1] of cases) {
      const page = await browser.newPage({
        viewport: { width, height },
        deviceScaleFactor: scale,
        reducedMotion: 'reduce',
      });
      page.setDefaultTimeout(3200);
      const button = (name) =>
        page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
      const click = (name) => button(name).click();
      page.on('pageerror', (e) => results.errors.push(e.message));
      page.on('request', (req) => {
        if (/^https?:/.test(req.url())) results.errors.push('unexpected network');
      });
      const visit = async (r) => {
        await page.goto(base + '#/' + r);
        await page.waitForFunction(
          (r) => document.querySelector('.pui') && location.hash === '#/' + r,
          r,
        );
        await page.evaluate(
          () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(true)))),
        );
        await page.evaluate(async () => {await document.fonts.ready; await Promise.all([...document.images].filter(i => i.loading !== 'lazy').map(i=>i.decode().catch(()=>{}))) });
      };
      const screenshot = async (name) => {
        await page.mouse.move(0, 0);
        const file = name + '-' + width + '.png';
        const buf = await page.screenshot({ path: resolve(out, file), animations: 'disabled' });
        results.screens++;
        if (!update) {
          const expected = resolve(__dirname, 'baseline', file);
          if (!fs.existsSync(expected) || !buf.equals(fs.readFileSync(expected)))
            results.different.push(file);
        }
      };
      await visit('chat');
      for (const theme of ['light', 'dark']) {
        if (theme === 'dark') {
          if (width < 768) await click('离线预览');
          await click('深色模式');
        }
        for (const r of routes) {
          await visit(r);
          const check = await page.evaluate(() => {
            const excess = [
              ...document.querySelectorAll(
                'html,body,main,.desk,.scroll,.page,.chatframe,.talk,.panel,.entry,.thread,.mobile,.compose,.list,.paper,.tabline',
              ),
            ]
              .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 2)
              .map((el) => el.className || el.nodeName);
            const last = document.querySelector('.msg:last-child'),
              thread = document.querySelector('.thread');
            if (last && last.getBoundingClientRect().bottom > thread.getBoundingClientRect().bottom + 2)
              excess.push('latest message');
            if (document.querySelector('.page header h1')?.getBoundingClientRect().height > 40)
              excess.push('heading wrapped');
            if (!document.querySelector('.page h1,.talk')) excess.push('missing title');
            if (
              document.querySelectorAll('img').length &&
              [...document.images].some((i) => i.complete && !i.naturalWidth)
            )
              excess.push('broken image');
            if (document.querySelector('.talk') && document.body.innerText.includes('AI生成'))
              excess.push('AI label');
            return excess;
          });
          results.views.push([r, width, height, scale, theme]);
          if (check.length) results.errors.push([r, width, theme, check]);
          if (
            (theme === 'light' && ([1440, 390].includes(width) || ['plugins', 'chat'].includes(r))) ||
            (theme === 'dark' && ['chat', 'plugins', 'growth/diary', 'settings/network'].includes(r))
          )
            await screenshot(theme + '-' + r.replace('/', '-'));
        }
      }
      if ([1440, 390].includes(width)) {
        const pass = (s) => results.actions.push([width, s]);
        await visit('plugins');
        await click('管理B站插件');
        await page.getByText('能做什么').waitFor();
        await screenshot('dark-bilibili');
        await page.locator('.link').first().click();
        await click('管理QQ插件');
        await click('群聊');
        await page.locator('.page select').selectOption('mention');
        await click('确认');
        assert.equal(await page.locator('.page select').inputValue(), 'mention');
        pass('QQ group policy');
        await click('停用');
        await click('取消');
        await click('停用');
        await click('确认');
        await button('启用').waitFor();
        pass('cancel + disable');
        await visit('chat');
        const area = page.locator('textarea');
        await area.fill('保留文字');
        const input = async (kind) =>
          page.evaluate((kind) => {
            const dt = new DataTransfer(),
              file = new File(
                [
                  Uint8Array.from(
                    atob(
                      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
                    ),
                    (c) => c.charCodeAt(0),
                  ),
                ],
                'test.png',
                { type: 'image/png' },
              );
            dt.items.add(file);
            document
              .querySelector('textarea')
              .dispatchEvent(
                kind === 'paste'
                  ? new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
                  : new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }),
              );
          }, kind);
        await input('paste');
        await page.locator('.chip').waitFor();
        assert.equal(await page.locator('.msg').count(), 5);
        await click('移除 test.png');
        assert.equal(await area.inputValue(), '保留文字');
        pass('paste without send + remove');
        await input('drop');
        await page.locator('.chip').waitFor();
        await area.press('Shift+Enter');
        assert.equal(await page.locator('.msg').count(), 5);
        await area.press('Enter');
        await page.locator('.msg:nth-of-type(6)').waitFor();
        await page.locator('.msg .photo').last().click();
        await page.locator('dialog img').waitFor();
        await page.keyboard.press('Escape');
        pass('drop + multiline + send + lightbox');
        await page
          .locator('input[type=file]')
          .setInputFiles({
            name: 'a.bin',
            mimeType: 'application/octet-stream',
            buffer: Buffer.from('test'),
          });
        await page.getByRole('alert').waitFor();
        pass('unsupported file blocked');
        await visit('consents');
        await page.locator('button.entry').first().click();
        await click('允许此功能');
        await click('取消');
        await click('允许此功能');
        await click('确认');
        await click('撤销授权');
        await click('确认');
        await click('关闭');
        pass('grant + revoke');
        await visit('memories');
        assert.equal(await page.getByText('偏好推测', { exact: false }).count(), 0);
        await click('待确认');
        await page.locator('.entry').first().click();
        await click('确认属实');
        await click('确认');
        await click('已确认');
        assert.equal(await page.locator('.entry').count(), 3);
        pass('candidate segregation + promotion');
        await visit('growth/diary');
        await click('申请公开');
        await click('确认');
        await button('等待审批').waitFor();
        pass('publish request only');
        await visit('settings/network');
        await click('模型分配');
        await page.locator('.page select').first().selectOption('direct');
        await click('确认');
        assert.equal(await page.locator('.page select').first().inputValue(), 'direct');
        assert(await page.locator('.page select').last().isDisabled());
        pass('model route + local lock');
        await click('订阅');
        await click('添加订阅');
        await page.locator('[name=name]').fill('测试');
        await page.locator('[name=url]').fill('https://example.invalid/preview');
        await click('保存');
        await page.getByText('离线样例 · 未下载').waitFor();
        assert(!(await page.content()).includes('example.invalid/preview'));
        pass('subscription redaction');
        await visit('settings/media');
        await page.locator('.tile').nth(1).click();
        await click('查看删除影响');
        await click('继续删除');
        await click('取消');
        assert.equal(await page.locator('.tile').count(), 4);
        await click('继续删除');
        await click('确认');
        await page.waitForFunction(() => document.querySelectorAll('.tile').length === 3);
        await visit('memories/album');
        assert.equal(await page.locator('.tile').count(), 2);
        pass('impact + cancel + remove + album');
        await visit('growth');
        await click('离线预览');
        await page.locator('dialog select').selectOption('error');
        await click('重试');
        await page.locator('.today').waitFor();
        pass('retry');
      }
      await page.close();
    }
  } catch (e) {
    results.errors.push(String(e));
    console.error(e);
  } finally {
    fs.writeFileSync(resolve(out, 'results.json'), JSON.stringify(results, null, 2));
    await browser.close();
    console.log(
      'views',
      results.views.length,
      'screens',
      results.screens,
      'actions',
      results.actions.length,
      'errors',
      results.errors,
      'different',
      results.different,
    );
    if (results.errors.length || results.different.length) process.exitCode = 1;
  }
})();
