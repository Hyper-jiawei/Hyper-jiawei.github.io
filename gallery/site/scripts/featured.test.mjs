import assert from "node:assert/strict";
import { test } from "node:test";
import { featuredRank, selectFeaturedPhotos } from "./featured.mjs";

test("photo selection accepts a switch, the Chinese label and legacy ranks", () => {
  for (const value of [true, "精选照片", 1]) assert.equal(featuredRank(value), 1);
  assert.equal(featuredRank(8), 8);
  for (const value of [false, undefined, null, "false", "", 0, -1, NaN, Infinity]) assert.equal(featuredRank(value), 0);
});

test("all marked photos across albums rotate, including more than five, while private/unmarked photos stay out", () => {
  const photos = Array.from({ length: 11 }, (_, i) => ({ file: `${i}.jpg`, featured: true }));
  const latest = { title: "new", photos: [...photos, { file: "not-featured.jpg", featured: false }] };
  const older = { title: "old", photos: [{ file: "rank2.jpg", featured: 2 }, { file: "rank1.jpg", featured: 1 }] };
  const privateAlbum = { private: true, photos: [{ featured: true }] };
  const selected = selectFeaturedPhotos([latest, older, privateAlbum]);
  assert.equal(selected.length, 13);
  assert.deepEqual(selected.slice(0, 11).map(({ photo }) => photo.file), photos.map((p) => p.file));
  assert.deepEqual(selected.slice(11).map(({ photo }) => photo.file), ["rank1.jpg", "rank2.jpg"]);
  assert.equal(selectFeaturedPhotos([{ photos: [{ featured: true }] }]).length, 1);
  assert.equal(selectFeaturedPhotos([{ photos: [{ featured: false }] }]).length, 0);
});

test("featured photos follow upload time across albums, not capture date or album date", () => {
  const albums = [
    { date: "2026-11-29", photos: [{ file: "recent-album.jpg", featured: 1, captureDate: "2026-11-29", uploadedAt: "2026-11-28T10:00:00.000Z" }] },
    { date: "2024-01-01", photos: [
      { file: "first-upload.jpg", featured: 1, uploadedAt: "2026-11-29T10:00:00.100Z" },
      { file: "latest-upload.jpg", featured: 8, captureDate: "2020-01-01", uploadedAt: "2026-11-29T10:00:00.200Z" },
      { file: "unselected.jpg", featured: false, uploadedAt: "2026-11-30T10:00:00.000Z" },
    ] },
    { private: true, photos: [{ file: "private.jpg", featured: true, uploadedAt: "2026-12-01T10:00:00.000Z" }] },
  ];
  const before = structuredClone(albums);
  assert.deepEqual(selectFeaturedPhotos(albums).map(({ photo }) => photo.file), ["latest-upload.jpg", "first-upload.jpg", "recent-album.jpg"]);
  assert.deepEqual(albums, before);
});

test("equal or unavailable upload times keep the existing stable order", () => {
  const photos = [
    { file: "rank2.jpg", featured: 2, uploadedAt: "2026-11-29T10:00:00.000Z" },
    { file: "rank1.jpg", featured: 1, uploadedAt: "2026-11-29T10:00:00.000Z" },
    { file: "missing.jpg", featured: true },
    { file: "invalid.jpg", featured: true, uploadedAt: "invalid" },
  ];
  assert.deepEqual(selectFeaturedPhotos([{ photos }]).map(({ photo }) => photo.file), ["rank1.jpg", "rank2.jpg", "missing.jpg", "invalid.jpg"]);
});
