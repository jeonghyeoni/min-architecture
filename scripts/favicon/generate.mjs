#!/usr/bin/env node
/**
 * 파비콘 생성기.
 *
 *   node scripts/favicon/generate.mjs
 *
 * public/ 의 favicon.ico 와 PNG 아이콘들을 전부 다시 만든다.
 * 로고(public/favicon.svg)를 바꾼 뒤에는 이 스크립트를 돌려야 반영된다.
 *
 * 왜 이렇게까지 하는가
 * - 네이버 검색결과의 파비콘은 루트의 전통적인 /favicon.ico 를 받아 쓴다.
 *   SVG 만 두면 읽지 못해 기본 지구본 아이콘이 대신 나온다.
 * - 크기별로 따로 렌더링한다. 큰 그림 한 장을 축소하면 작은 크기에서 획이
 *   뭉개진다. 목표 크기로 바로 그리면 브라우저가 그 크기에 맞춰 또렷하게 뽑는다.
 * - 16px·24px 은 원본 로고 대신 scripts/favicon/mark-small.svg 를 쓴다.
 *   원본은 집 외곽선 안에 창문과 세로 바가 들어 있어 그 크기에서는 뭉개진다.
 *
 * 준비물
 *   npm i -D playwright && npx playwright install chromium
 *   (로고를 바꿀 때만 쓰는 도구라 평소에는 설치해 둘 필요가 없다.
 *    결과물은 public/ 에 커밋되어 있으므로 빌드에는 영향이 없다)
 *   크로미움 경로를 직접 지정하려면 CHROME_PATH 환경변수를 쓴다.
 */
import { chromium } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const PUBLIC = path.join(ROOT, "public");

/** 각 크기를 어느 마크로 그릴지, 마크가 화면을 얼마나 채울지 */
const PLAN = [
  { size: 16, mark: "small", fill: 0.98 },
  { size: 24, mark: "small", fill: 0.96 },
  { size: 32, mark: "logo", fill: 0.92 },
  { size: 48, mark: "logo", fill: 0.9 },
  { size: 64, mark: "logo", fill: 0.88 },
  { size: 180, mark: "logo", fill: 0.82 }, // apple-touch-icon: 모서리가 둥글게 잘린다
  { size: 192, mark: "logo", fill: 0.84 },
  { size: 512, mark: "logo", fill: 0.86 },
];

/** favicon.ico 에 담을 크기. 큰 것은 PNG 로 따로 둔다 — BMP 는 무압축이라 금방 커진다. */
const ICO_SIZES = [16, 24, 32, 48, 64];

/**
 * ICO 안에 들어가는 BMP(DIB) 한 장.
 * 높이는 컬러+마스크 합산으로 2배를 적고, 픽셀은 아래 행부터 BGRA 로 쌓는다.
 * PNG 내장 ICO 는 최신 브라우저는 읽지만 오래된 디코더가 못 읽는 경우가 있어
 * 크롤러를 상대로는 호환성이 넓은 BMP 를 쓴다.
 */
function toDib(rgba, size) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);

  const colour = Buffer.alloc(size * size * 4);
  let o = 0;
  for (let y = size - 1; y >= 0; y--) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      colour[o++] = rgba[i + 2]; // B
      colour[o++] = rgba[i + 1]; // G
      colour[o++] = rgba[i];     // R
      colour[o++] = rgba[i + 3]; // A
    }
  }

  // 32bpp 알파를 쓰므로 AND 마스크는 전부 0. 행은 4바이트 정렬.
  const mask = Buffer.alloc((((size + 31) >> 5) << 2) * size);
  return Buffer.concat([header, colour, mask]);
}

function buildIco(images) {
  const count = images.length;
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(count, 4);

  const dir = [];
  const body = [];
  let offset = 6 + 16 * count;

  for (const { size, dib } of images) {
    const e = Buffer.alloc(16);
    e.writeUInt8(size === 256 ? 0 : size, 0);
    e.writeUInt8(size === 256 ? 0 : size, 1);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(dib.length, 8);
    e.writeUInt32LE(offset, 12);
    dir.push(e);
    body.push(dib);
    offset += dib.length;
  }

  return Buffer.concat([head, ...dir, ...body]);
}

const page_html = (svg, size, fill) => `<!doctype html><meta charset="utf-8">
<style>
  html, body { margin: 0; width: ${size}px; height: ${size}px; }
  body { background: #fff; display: flex; align-items: center; justify-content: center; }
  svg { width: ${fill * 100}%; height: auto; display: block; }
</style>
${svg}`;

const marks = {
  logo: await fs.readFile(path.join(PUBLIC, "favicon.svg"), "utf8"),
  small: await fs.readFile(path.join(HERE, "mark-small.svg"), "utf8"),
};

// CHROME_PATH 가 있으면 그걸 쓰고, 없으면 Playwright 가 설치한 크로미움을 쓴다.
const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
);
const rendered = new Map();

for (const { size, mark, fill } of PLAN) {
  // 작은 크기는 4배로 그린 뒤 브라우저가 줄이게 하면 가장자리가 매끄럽다.
  const scale = size <= 64 ? 4 : 1;
  const page = await browser.newPage({
    viewport: { width: size, height: size },
    deviceScaleFactor: scale,
  });
  await page.setContent(page_html(marks[mark], size, fill));
  await page.waitForTimeout(100);

  // 캔버스에서 RGBA 를 직접 뽑는다. PNG 를 다시 디코딩할 필요가 없다.
  const shot = await page.screenshot({ type: "png" });
  const rgba = await page.evaluate(
    async ([b64, s]) => {
      const img = new Image();
      img.src = "data:image/png;base64," + b64;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = c.height = s;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, s, s);
      return Array.from(ctx.getImageData(0, 0, s, s).data);
    },
    [shot.toString("base64"), size],
  );

  rendered.set(size, { png: shot, rgba: Uint8Array.from(rgba) });
  await page.close();
}

await browser.close();

// favicon.ico
const ico = buildIco(
  ICO_SIZES.map((size) => ({ size, dib: toDib(rendered.get(size).rgba, size) })),
);
await fs.writeFile(path.join(PUBLIC, "favicon.ico"), ico);

// PNG 아이콘들
const PNG_OUT = {
  16: "favicon-16x16.png",
  32: "favicon-32x32.png",
  180: "apple-touch-icon.png",
  192: "icon-192.png",
  512: "icon-512.png",
};
for (const [size, name] of Object.entries(PNG_OUT)) {
  await fs.writeFile(path.join(PUBLIC, name), rendered.get(Number(size)).png);
}

console.log(`favicon.ico  ${ICO_SIZES.join("/")}px  ${ico.length.toLocaleString()} bytes`);
for (const name of Object.values(PNG_OUT)) {
  const { size } = await fs.stat(path.join(PUBLIC, name));
  console.log(`  ${name.padEnd(22)} ${size.toLocaleString().padStart(8)} bytes`);
}
