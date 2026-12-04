// Shared pictures are shrunk before Claude reads them (Claude bills by the pixel):
// the JPEG and PNG readers, the box-filter shrink, EXIF turning, and what the
// share and Telegram paths send. The small fixtures were made with Pillow.
//
//   deno run -A tests/image_test.ts
import { decodeBase64 } from "jsr:@std/encoding@1/base64";
import { encodePng, jpegSize, MAX_PIXELS, readPicture, shrinkImage } from "../supabase/functions/nudnik/image.ts";
import { readShare } from "../supabase/functions/nudnik/app.ts";
import { photoSize } from "../supabase/functions/nudnik/telegram.ts";

const eq = (a: unknown, b: unknown, msg: string) => { if (String(a) !== String(b)) { console.error("✘", msg, a, "!==", b); Deno.exit(1); } console.log("✔", msg); };

const FIXTURES: Record<string, string> = {
  jpeg420rst: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAwAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/90ABAAD/9oADAMBAAIRAxEAPwD5booor+fz/XwKKKKAPnOiiiv9/D/Ec//Q/M+iiiv9fD4M+jKKKK/wDP8AbgKKKKAP/9H8z6KKK/18PgwooooA+jKKKK/wDP8Abg//0vluiiiv5/P9fD5zooor/fw/xHCiiigD/9k=",
  jpegOrient6: "/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAwAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5booor+fz/XwKKKKAPnOiiiv9/D/EcKKKKAPoyiiiv8Az/bgKKKKAPnOiiiv9/D/EcKKKKAPoyiiiv8Az/bgKKKKAPnOiiiv9/D/EcKKKKAP/2Q==",
  jpegProgressive: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wgARCAAwAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAWAQEBAQAAAAAAAAAAAAAAAAAACAf/2gAMAwEAAhADEAAAAZaM/r4Cci/ojAowgG3AJyL+iMCjCAbcAnIv6IwP/8QAFBABAAAAAAAAAAAAAAAAAAAAUP/aAAgBAQABBQJD/8QAFBEBAAAAAAAAAAAAAAAAAAAAMP/aAAgBAwEBPwFP/8QAFBEBAAAAAAAAAAAAAAAAAAAAMP/aAAgBAgEBPwFP/8QAFBABAAAAAAAAAAAAAAAAAAAAUP/aAAgBAQAGPwJD/8QAFBABAAAAAAAAAAAAAAAAAAAAUP/aAAgBAQABPyFD/9oADAMBAAIAAwAAABAAAAAAAAAAAAD/xAAUEQEAAAAAAAAAAAAAAAAAAAAw/9oACAEDAQE/EE//xAAUEQEAAAAAAAAAAAAAAAAAAAAw/9oACAECAQE/EE//xAAUEAEAAAAAAAAAAAAAAAAAAABQ/9oACAEBAAE/EEP/2Q==",
  jpegGray: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/wAALCAAwAEABAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APluiiivnOiiivoyiiivnOiiivoyiiivnOiiivoyiiivnOiiivoyiiivnOiiivoyiiivnOiiiv/Z",
  pngGray8: "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAAAAACpleexAAAAI0lEQVR4nGMUYSAOMBGpblThqMJhrpDx2YBZPapwVOGQVAgAY44BSVemmskAAAAASUVORK5CYII=",
  pngGray1: "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoAQAAAACkhYXAAAAAoklEQVR4nGWLwQpBQRhGz/xNmuXYyUJXeQ7JC3kD7sJ7SHkKKd5DmiUbrmyU28xnIVn4FqdOpw/+5odhGok/gfpXY1wOA/YRA4xxN0yJ4MCFSQVAHQh48D27PQZQEwAmlX2q0/f/pS+vc8Yel/Vog9RKpuJ3heOzUYNS0QJpfxXNvNXT5eIPlRNQu0TpdyhFSZYzqzuNrhJKarOxwm85tWmmN2YkSGgAXpf+AAAAAElFTkSuQmCC",
  pngRgbaTransparentBottom: "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAYAAACM/rhtAAAAN0lEQVR4nO3OMQ0AIAADsIF/zyCBYweQtAo6kqw8bN4OnAi2BFuCLcGWYEuwJdgSbAkCAAD8bAMLxAEn5fRvugAAAABJRU5ErkJggg==",
  pngPalette: "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoAQMAAAC2MCouAAAABlBMVEXm5uYUFBQeoWVPAAAAFElEQVR4nGP8z8DAwMDEQG9yoAAACrgBJ5Rk0E4AAAAASUVORK5CYII=",
  pngGray16: "iVBORw0KGgoAAAANSUhEUgAAACgAAAAoEAAAAAD5BTvyAAAANUlEQVR4nO3PAQkAIBAEQd8M3z/e57DECQqzAQa2ule0neWAQCAQ+A9YM1nw/WUgEAgEXgIPV7cCQ+EvFC0AAAAASUVORK5CYII=",
};
const fx = (k: string) => decodeBase64(FIXTURES[k]);

/** The average colour of a rectangle, rounded. */
function mean(p: { rgb: Uint8Array; width: number }, x0: number, y0: number, x1: number, y1: number): number[] {
  const s = [0, 0, 0];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) for (let c = 0; c < 3; c++) s[c] += p.rgb[(y * p.width + x) * 3 + c];
  return s.map((v) => Math.round(v / ((x1 - x0) * (y1 - y0))));
}
const near = (a: number[], b: number[], tol: number) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

// ---- a PNG that is already small enough is left as it is
const flat = new Uint8Array(600 * 800 * 3).fill(200);
eq(await shrinkImage(await encodePng(flat, 600, 800), "image/png"), null, "480K pixels: sent as is");
eq(await shrinkImage(new Uint8Array([1, 2, 3]), "image/png"), null, "not a PNG: sent as is");
eq(await shrinkImage(fx("jpegGray"), "image/gif"), null, "a GIF: sent as is");

// ---- an iPhone-sized screenshot: 2×2 blocks of colour shrink to exactly those colours
const W = 1180, H = 2556;
const big = new Uint8Array(W * H * 3);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const o = (y * W + x) * 3, bx = x >> 1, by = y >> 1;
  big[o] = (bx * 7) & 255; big[o + 1] = (by * 3) & 255; big[o + 2] = (bx + by) & 1 ? 255 : 0;
}
const half = await shrinkImage(await encodePng(big, W, H), "image/png", (W * H) / 4);
eq(half && `${half.width}x${half.height} ${half.media_type}`, "590x1278 image/png", "a quarter of the pixels: half each side");
const back = (await readPicture(half!.bytes, "image/png"))!;
let same = true;
for (let y = 0; y < back.height && same; y++) for (let x = 0; x < back.width; x++) {
  const o = (y * back.width + x) * 3;
  if (back.rgb[o] !== ((x * 7) & 255) || back.rgb[o + 1] !== ((y * 3) & 255) || back.rgb[o + 2] !== ((x + y) & 1 ? 255 : 0)) { same = false; break; }
}
eq(same, true, "every pixel is the average of its 2×2 block");
const def = await shrinkImage(await encodePng(big, W, H), "image/png");
eq(def!.width * def!.height <= MAX_PIXELS && def!.width * def!.height > MAX_PIXELS * 0.99, true, "by default: just under MAX_PIXELS");
eq(Math.abs(def!.width / def!.height - W / H) < 0.01, true, "same shape");

// ---- JPEG: 4:2:0 with restart markers, red left half and blue right half
eq(JSON.stringify(jpegSize(fx("jpeg420rst"))), JSON.stringify({ height: 48, width: 64 }), "JPEG size from its header");
let p = (await readPicture(fx("jpeg420rst"), "image/jpeg"))!;
eq(`${p.width}x${p.height}`, "64x48", "JPEG decoded");
eq(near(mean(p, 2, 2, 28, 46), [220, 30, 30], 6) && near(mean(p, 36, 2, 62, 46), [30, 30, 220], 6), true, "colours right (restart markers too)");
const s = (await shrinkImage(fx("jpeg420rst"), "image/jpeg", 768))!;
eq(`${s.width}x${s.height} ${s.media_type}`, "32x24 image/png", "a JPEG comes back as a smaller PNG");
p = (await readPicture(s.bytes, "image/png"))!;
eq(near(mean(p, 1, 1, 14, 23), [220, 30, 30], 8) && near(mean(p, 18, 1, 31, 23), [30, 30, 220], 8), true, "and keeps its colours");

// ---- EXIF orientation 6 (stored sideways): turned upright, red on top
p = (await readPicture(fx("jpegOrient6"), "image/jpeg"))!;
eq(`${p.width}x${p.height}`, "48x64", "orientation 6 is turned");
eq(near(mean(p, 2, 2, 46, 28), [220, 30, 30], 6) && near(mean(p, 2, 36, 46, 62), [30, 30, 220], 6), true, "red on top, blue below");
const turned = (await shrinkImage(fx("jpegOrient6"), "image/jpeg", 768))!;
eq(`${turned.width}x${turned.height}`, "24x32", "and the smaller one is upright too");

// ---- what this reader does not handle is sent as it came
eq(await readPicture(fx("jpegProgressive"), "image/jpeg"), null, "progressive JPEG: not read");
eq(await shrinkImage(fx("jpegProgressive"), "image/jpeg", 768), null, "so it is sent as it is");
p = (await readPicture(fx("jpegGray"), "image/jpeg"))!;
const gl = mean(p, 2, 2, 28, 46), gr = mean(p, 36, 2, 62, 46);
eq(gl[0] === gl[1] && gl[1] === gl[2] && near([gl[0], gr[0]], [87, 52], 4), true, `a gray JPEG reads as gray (${gl[0]}, ${gr[0]})`);

// ---- PNG kinds: dark top half, light bottom half
for (const k of ["pngGray8", "pngGray1", "pngPalette", "pngGray16"]) {
  p = (await readPicture(fx(k), "image/png"))!;
  const top = mean(p, 0, 0, 40, 20)[0], bottom = mean(p, 0, 20, 40, 40)[0];
  eq(top < 80 && bottom > 180, true, `${k}: dark top (${top}), light bottom (${bottom})`);
}
p = (await readPicture(fx("pngRgbaTransparentBottom"), "image/png"))!;
eq(mean(p, 0, 0, 40, 20).join() + " / " + mean(p, 0, 20, 40, 40).join(), "0,0,0 / 255,255,255", "transparency is laid over white");

// ---- the share path: a big screenshot goes to Claude smaller, as PNG
const form = new FormData();
form.append("token", "nds-x");
form.append("file", new Blob([await encodePng(big, W, H) as BlobPart], { type: "image/png" }), "Screenshot.png");
const shared = await readShare(new Request("http://x/share", { method: "POST", body: form }));
const sent = (await readPicture(decodeBase64(shared.image!.data), shared.image!.media_type))!;
eq(`${shared.image!.media_type} ${sent.width * sent.height <= MAX_PIXELS}`, "image/png true", "a shared screenshot is shrunk");
const tiny = await readShare(new Request("http://x/share", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ token: "t", image: FIXTURES.jpeg420rst }),
}));
eq(tiny.image!.media_type + " " + (tiny.image!.data === FIXTURES.jpeg420rst), "image/jpeg true", "a small picture is sent unchanged");

// ---- Telegram: the photo size nearest MAX_PIXELS, not the original
const sizes = (w: number, h: number) => [90, 320, 800, 1280, 2560].map((side) => {
  const k = side / Math.max(w, h);
  return { width: Math.round(w * k), height: Math.round(h * k), file_size: Math.round(w * k * h * k * 0.3) };
});
eq(JSON.stringify(photoSize(sizes(1179, 2556))), JSON.stringify(sizes(1179, 2556)[3]), "a screenshot: the 1280 size (590×1280)");
eq(photoSize(sizes(4032, 3024))!.width, 1280, "a photo: 1280×960, shrunk the rest of the way");
eq(photoSize([{ width: 3000, height: 3000, file_size: 100 }])!.width, 3000, "only a big one: that one");

console.log("all good");
