// Makes public/logos-trim/<ABBR>.png: each team logo with its empty (see-through)
// margins cut off, so the art itself can fill a small space (the stream scoreboard's
// team banners). Run it again after adding or changing a logo in public/logos/:
//   npm install --no-save puppeteer-core@24 && node trim-logos.js
// (uses the local Chrome to read and re-save the pictures).
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const SRC = path.join(__dirname, 'public', 'logos');
const OUT = path.join(__dirname, 'public', 'logos-trim');
const CHROME = process.env.CHROME_PATH || (process.platform === 'win32'
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/google-chrome');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  const page = await browser.newPage();
  for (const f of fs.readdirSync(SRC).filter(x => x.endsWith('.png'))) {
    const src = 'data:image/png;base64,' + fs.readFileSync(path.join(SRC, f)).toString('base64');
    const out = await page.evaluate(async src => {
      const img = new Image();
      await new Promise(r => { img.onload = r; img.src = src; });
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let x0 = c.width, x1 = -1, y0 = c.height, y1 = -1;
      for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
        if (d[(y * c.width + x) * 4 + 3] > 24) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      }
      if (x1 < 0) return null;
      const w = x1 - x0 + 1, h = y1 - y0 + 1;
      const t = document.createElement('canvas');
      t.width = w; t.height = h;
      t.getContext('2d').drawImage(c, x0, y0, w, h, 0, 0, w, h);
      return { data: t.toDataURL('image/png').split(',')[1], w, h, ow: c.width, oh: c.height };
    }, src);
    if (!out) { console.log(f, 'empty, skipped'); continue; }
    fs.writeFileSync(path.join(OUT, f), Buffer.from(out.data, 'base64'));
    console.log(f, `${out.ow}x${out.oh} -> ${out.w}x${out.h}`);
  }
  await browser.close();
})();
