const assert = require('node:assert/strict');

const fs = require('node:fs');

const os = require('node:os');

const path = require('node:path');

const test = require('node:test');

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'webvlc-mediabunny-test-'));

const mediaRoot = path.join(testRoot, 'media');

const filePath = path.join(mediaRoot, 'clip.mp4');

fs.mkdirSync(mediaRoot, { recursive: true });

fs.writeFileSync(filePath, 'media');

process.env.WEBVLC_DATA_DIR = path.join(testRoot, 'data');

process.env.WEBVLC_SETTINGS_PATH = path.join(testRoot, 'settings.json');

process.env.WEBVLC_FFMPEG_PATH = path.join(testRoot, 'missing-ffmpeg');

process.env.WEBVLC_MEDIA_DIR = mediaRoot;

const { saveBrowserThumbnail } = require('../server');

const db = require('../db');

const library = require('../library');

const { thumbnailPathFor } = require('../config');

db.syncFolders(library.getLibraryFolders());

const media = db.getAllActiveVideos().find((item) => item.full_path === filePath);

const mediabunnyBundlePath = path.join(path.dirname(require.resolve('mediabunny')), 'mediabunny.min.cjs');

test.after(() => {
  db.closeDb();

  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('Mediabunny is available locally and browser thumbnails are validated and cached', async () => {
  assert.ok(media, 'the test video should be indexed');
  assert.match(fs.readFileSync(mediabunnyBundlePath, 'utf8'), /Mediabunny/);

  const invalid = await saveBrowserThumbnail(media.id, Buffer.from('not a jpeg'));

  assert.equal(invalid.status, 400);

  const malformed = await saveBrowserThumbnail(media.id, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  assert.equal(malformed.status, 400);

  const oversized = await saveBrowserThumbnail(media.id, Buffer.alloc(512 * 1024 + 1));

  assert.equal(oversized.status, 413);

  const jpeg = fs.readFileSync(path.join(__dirname, 'fixtures', 'mediabunny-thumbnail.jpg'));
  const saved = await saveBrowserThumbnail(media.id, jpeg);

  assert.equal(saved.status, 201);
  assert.deepEqual(fs.readFileSync(thumbnailPathFor(filePath)), jpeg);

  const cached = await saveBrowserThumbnail(media.id, jpeg);

  assert.deepEqual(cached, { status: 200, body: { success: true, cached: true } });
});
