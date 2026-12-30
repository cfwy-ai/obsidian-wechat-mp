import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { parseDocument, DomUtils } from 'htmlparser2';
import { prepareArticleCopy, DEFAULT_CLIPBOARD_HTML_LIMIT } from '../plugin/copy.mjs';
import { createClipboardImageTransformer } from '../plugin/copy-image-encoding.mjs';

const photo = n => ({ origin: 'article', url: 'app://image-' + n, target: n + '.png' });
const heading = n => {
  const bytes = Buffer.alloc(80, n);
  return {
    origin: 'generated', target: 'h1-' + n + '.png', alt: n + ' · 步骤',
    mimeType: 'image/png', bytes, url: 'data:image/png;base64,' + bytes.toString('base64'),
  };
};
const tag = image => '<img src="' + image.url + '"' + (image.alt ? ' alt="' + image.alt + '"' : '') + '>';
const root = (content, color = '#fff') => '<section id="nice" style="background-color:' + color + '">' + content + '</section>';
const io = (size = 100) => ({
  resolveFile: path => ({ path, stat: { mtime: 1, size } }),
  readBinary: async () => Buffer.alloc(size),
  _clipboard: { write() { throw Error('不得写入系统剪贴板'); } },
});

// NativeImage 简化替身。保留 alpha 字节语义，检查仅允许在白底展平透明外沿。
function frameFixture({ interior = false, jpegBytes = 80000, pngBytes = 220000 } = {}) {
  const width = 400, height = 400;
  const bitmap = Buffer.alloc(width * height * 4, 255);
  bitmap.set([0, 0, 0, 0], 0);
  bitmap.set([48, 50, 60, 128], 4);
  if (interior) bitmap[(width * 200 + 200) * 4 + 3] = 80;
  const originals = Buffer.from(bitmap), calls = [];
  const pngImage = {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: () => bitmap,
    toPNG: () => Buffer.alloc(pngBytes),
    toJPEG: () => { throw Error('有透明像素时不能直接转 JPEG'); },
  };
  const nativeImage = {
    createFromBuffer: () => pngImage,
    createFromBitmap(pixels, options) {
      assert.deepEqual([options.width, options.height], [width, height]);
      assert.deepEqual([...pixels.subarray(0, 8)], [255, 255, 255, 255, 175, 177, 187, 255]);
      assert.deepEqual(bitmap, originals);
      return {
        isEmpty: () => false,
        toJPEG(quality) { calls.push(quality); return Buffer.alloc(jpegBytes); },
      };
    },
  };
  return { calls, transform: createClipboardImageTransformer({ nativeImage }) };
}

test('小稿保留原图和原文，准备阶段只返回数据，不调用剪贴板', async () => {
  const image = photo(1);
  const { calls, transform } = frameFixture();
  const { parts, optimized } = await prepareArticleCopy({
    html: root(tag(image)), images: [image], text: '原文\n第二行',
    transformImage: transform, themeId: 'simple-sketch', ...io(),
  });
  assert.equal(optimized, false);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].text, '原文\n第二行');
  assert.match(parts[0].html, /data:image\/png/);
  assert.deepEqual(calls, []);
});

test('25 张透明边截图和 4 张编号标题图可在 4 MiB 内完整复制，透明截图原稿保持不变', async () => {
  const photos = Array.from({ length: 25 }, (_, index) => photo(index + 1));
  const headers = Array.from({ length: 4 }, (_, index) => heading(index + 1));
  const { calls, transform } = frameFixture();
  const images = [...photos, ...headers];
  const reads = [];
  const plan = await prepareArticleCopy({
    html: root(headers.map(i => '<h1>' + tag(i) + '</h1>').join('') + photos.map(tag).join(''), 'rgb(255, 255, 255)'),
    themeId: 'simple-sketch', images, ...io(),
    readBinary: async file => { reads.push(file.path); return Buffer.from([1]); },
    transformImage: transform,
  });
  assert.equal(plan.optimized, true);
  assert.equal(plan.parts.length, 1);
  assert.equal(reads.length, photos.length);
  const result = plan.parts[0];
  assert.equal(result.stats.articleImages.embedded, 25);
  assert.equal(result.stats.headingImages.embedded, 4);
  assert.equal(result.stats.headingImages.textFallbacks, 0);
  assert.equal(calls.length, 25);
  assert.ok(calls.every(n => n === 85));
  assert.equal((result.html.match(/data:image\/jpeg/g) ?? []).length, 25);
  assert.equal((result.html.match(/data:image\/png/g) ?? []).length, 4);
  assert.doesNotMatch(result.html, /data-wechat-image-placeholder|app:\/\//);
  assert.ok(Buffer.byteLength(result.html) <= DEFAULT_CLIPBOARD_HTML_LIMIT);
  const input = io().resolveFile(photos[0].target);
  assert.equal((await transform(Buffer.alloc(1), input, 'image/png', photos[0])).mimeType, 'image/png');
});

test('不合成深色或不明背景、中心透明图片、其他主题或具有混合背景的复用图片', async () => {
  for (const mode of ['dark', 'unknown', 'inner', 'other', 'shared']) {
    const image = photo(mode);
    const { transform, calls } = frameFixture({ interior: mode === 'inner', pngBytes: 2000, jpegBytes: 5 });
    const content = tag(image) + (mode === 'shared' ? '<div style="background-color:#332211">' + tag(image) + '</div>' : '');
    const html = root(content, mode === 'dark' ? '#242424' : mode === 'unknown' ? 'transparent' : '#fff');
    await assert.rejects(prepareArticleCopy({
      html, images: [image], transformImage: transform, maxSingleImageBytes: 100,
      themeId: mode === 'other' ? 'different' : 'simple-sketch', ...io(),
    }), /未写入剪贴板/);
    assert.equal(calls.length, 0);
  }
});

test('分段保持编号顺序、成对画廊、装饰、远程背景和纯文本，分段之间不重复读取原图', async () => {
  const background = { origin: 'theme', target: 'paper', url: 'app://paper', wechatUrl: 'https://res.wx.qq.com/sample/paper.png' };
  const theme = { origin: 'theme', target: 'banner.png', url: 'app://banner' };
  const headers = [1, 2, 3, 4].map(heading);
  const photos = Array.from({ length: 8 }, (_, i) => photo(i));
  const content = headers.map((h, i) => '<h1>' + tag(h) + '</h1><p>内容' + (i+1) + '</p>'
    + '<section data-wechat-gallery-row="' + i + '">' + tag(photos[i * 2]) + tag(photos[i * 2 + 1]) + '</section>').join('');
  const html = '<section id="nice" style="background-image:url(\'app://paper\')">' + tag(theme) + content + tag(theme) + '</section>';
  const reads = [];
  const result = await prepareArticleCopy({
    ...io(290),
    readBinary: async file => { reads.push(file.path); return Buffer.alloc(290); },
    html, images: [background, theme, ...photos, ...headers], maxHtmlBytes: 1800,
  });
  assert.ok(result.parts.length >= 3);
  assert.equal(reads.length, 9);
  const sum = fn => result.parts.reduce((total, part) => total + fn(part.stats), 0);
  assert.equal(sum(st => st.headingImages.embedded), 4);
  assert.equal(sum(st => st.articleImages.embedded), 8);
  assert.equal(sum(st => st.themeImages.embedded), 2);
  assert.equal(sum(st => st.themeBackgrounds.remote), result.parts.length);
  for (const part of result.parts) {
    assert.ok(Buffer.byteLength(part.html) <= 1800);
    assert.match(part.html, /res\.wx\.qq\.com\/sample\/paper\.png/);
    assert.doesNotMatch(part.html, /app:\/\/|data-wechat-image-placeholder/);
    const docs = parseDocument(part.html).children;
    assert.equal(docs.length, 1);
    const rows = DomUtils.findAll(n => n.attribs['data-wechat-gallery-row'] != null, docs);
    for (const row of rows) assert.equal(row.children.filter(n => n.name === 'img').length, 2);
  }
  assert.equal(result.parts.map(p => p.text).join('').replace(/\s/g,''), '1·步骤内容12·步骤内容23·步骤内容34·步骤内容4');
});

test('找不到图片、原图单张超限、不可拆分的画廊均禁止交付残缺内容', async () => {
  const image = photo(1);
  const options = { html: root('<p>这段内容要保留</p>' + tag(image)), images: [image], ...io() };
  await assert.rejects(prepareArticleCopy({ ...options, resolveFile: () => null }), /找不到图片/);
  await assert.rejects(prepareArticleCopy({ ...options, maxSourceImageBytes: 50 }), /上限/);
  await assert.rejects(prepareArticleCopy({
    ...options, html: root('<section data-wechat-gallery-row="1">' + tag(image).repeat(2) + '</section>'), maxImageBytes: 80,
  }), /图片组/);
});

test('主动分段优先按 H1 切，导语保留在第一段，分割线跟着后面的标题', async () => {
  const headers = [1, 2, 3, 4].map(heading);
  const chapters = headers.map((h, n) =>
    '<h1>' + tag(h) + '</h1><h2>细节</h2><p>第' + (n + 1) + '节</p>');
  const content = '<p>导语</p>' + chapters.join('<hr>');
  const options = { ...io(), html: root(content), images: headers };
  assert.equal((await prepareArticleCopy(options)).parts.length, 1);
  const { parts } = await prepareArticleCopy({ ...options, forceSplit: true });
  assert.equal(parts.length, 4);
  for (const [i, part] of parts.entries()) {
    assert.equal(part.stats.headingImages.embedded, 1);
    assert.equal(part.stats.headingImages.textFallbacks, 0);
    assert.ok(part.html.includes(headers[i].url));
    assert.equal(part.html.includes('导语'), i === 0);
    assert.equal(part.html.includes('<hr'), i !== 0);
    assert.match(part.html, /<h2>细节<\/h2>/);
    assert.ok(part.text.endsWith('第' + (i + 1) + '节'));
  }
});

test('主动分段可拆普通段落，单个完整图组或单个正文块保持原样', async () => {
  const options = { forceSplit: true, ...io() };
  const { parts } = await prepareArticleCopy({ ...options, html: root('<p>甲</p><p>乙</p>') });
  assert.deepEqual(parts.map(p => p.text), ['甲', '乙']);
  for (const html of [root('<p>单段</p>'), root('<section data-wechat-gallery-row="1">' +
    tag(photo(1)) + tag(photo(2)) + '</section>')]) {
    const plan = await prepareArticleCopy({
      ...options, html, images: html.includes('data-wechat-gallery-row') ? [photo(1), photo(2)] : [],
    });
    assert.equal(plan.parts.length, 1);
    assert.equal(plan.parts[0].stats.articleImages.placeholders, 0);
  }
});

test('主动分段后只继续拆超限章节，保留每个正文图一次', async () => {
  const photos = Array.from({length: 5}, (_, i) => photo(i));
  const html = root('<h1>第一节</h1>' + photos.slice(0,4).map(tag).join('') + '<h1>第二节</h1>' + tag(photos[4]));
  const { parts } = await prepareArticleCopy({
    ...io(320), forceSplit: true, html, images: photos, maxHtmlBytes: 1100,
  });
  assert.ok(parts.length > 2);
  assert.equal(parts.at(-1).text, '第二节');
  assert.equal(parts.at(-1).stats.articleImages.embedded, 1);
  assert.equal(parts.reduce((n, part) => n + part.stats.articleImages.embedded, 0), 5);
  for (const part of parts) {
    assert.ok(part.stats.limits.htmlBytes <= 1100);
    assert.equal(part.stats.articleImages.placeholders, 0);
  }
});
