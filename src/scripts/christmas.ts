// Plays the full-page Christmas message. What's in it, and when it plays by
// itself: src/components/ChristmasMessage.astro. Its looks:
// src/styles/christmas-message.css.
//
// The blue strip covers the page. The sleigh tows MERRY in from the right,
// then CHRISTMAS! from the left; the stickers cheer and a gift tag drops
// down. Then the strip lifts, and the two words shrink onto the garland at
// the top of the page (Christmas.astro). Pressing the garland plays it
// again. A click, Escape or Skip goes straight to the end.
//
// People who've turned off animations get a still picture that fades in and
// out.
export {};

declare global {
  interface Window { xmas: { over: () => void; playing: () => void } }   // set in ChristmasMessage.astro
}

// ----- the timetable, in ms (0 = the strip is covering the page) -----
const PASSES = [350, 1650];  // the sleigh flies in with MERRY, then back with CHRISTMAS!
const TOW = 1000;            // how long it tows each word before letting go
const FAR = 3400;            // it flies off past the moon, far away...
const FAR_TIME = 2800;       // ...taking this long
const END = 6900;            // the strip lifts and the words fly to the garland
const FLY = 1000;            // how long that takes each of them
const STILL = 5000;          // no animations: how long the picture stays up

const HITCH = 0.945;         // where the rope's tied, across the sleigh picture (also in the CSS)
const COAST = 5.5;           // how quickly a word slows down once it's let go (higher = sooner)

const root = document.documentElement;
const still = matchMedia('(prefers-reduced-motion: reduce)');
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const mix = (a: number, b: number, p: number) => a + (b - a) * p;
const clamp = (n: number) => Math.min(1, Math.max(0, n));
const degrees = (slope: number) => Math.atan(slope) * 180 / Math.PI;
// 1 until t = 0 (seconds), then swings to rest at 0, like something let go of
const ring = (t: number, fade: number, beat: number) => t < 0 ? 1 : Math.exp(-fade * t) * Math.cos(beat * t);
// 0 to 1, pulling back a little first and going a little past the end
const swoop = (p: number) => {
  const c = 1.6, q = 2 * p - 2;
  return p < 0.5 ? (4 * p * p * ((c + 1) * 2 * p - c)) / 2 : (q * q * ((c + 1) * q + c) + 2) / 2;
};

// =====================================================
// The two words
// =====================================================

interface Word {
  el: HTMLElement;
  strings: SVGPathElement[];
  flags: { el: HTMLElement; x: number }[];
  width: number;      // its string's width and sag, in em like everything
  sag: number;        // in ChristmasFlags.astro
  way: 1 | -1;        // which way the sleigh tows it: -1 = left, 1 = right
  letGo: number;      // when the sleigh lets go of it (ms)
  em: number;         // 1em in px, and its place on the screen
  left: number;
  top: number;
  away: number;       // px from there, once the message is ending
}

// how far below its ends the string hangs at x (em)
const hang = ({ width, sag }: Word, x: number) => 4 * sag * (x / width) * (1 - x / width);

function readWord(el: HTMLElement, i: number): Word {
  const { width, height } = el.querySelector('svg')!.viewBox.baseVal;
  return {
    el,
    strings: [...el.querySelectorAll('path')],
    flags: [...el.querySelectorAll<HTMLElement>('.merry-flag')].map((flag) => ({ el: flag, x: parseFloat(flag.style.left) })),
    width: width / 100,
    sag: height / 100,
    way: i ? 1 : -1,
    letGo: PASSES[i] + TOW,
    em: 0, left: 0, top: 0, away: 0,
  };
}

// bends a word's string into the shape y(x), with the flags hanging off it.
// x and y are in em; lean = how far each flag is blown sideways (degrees)
function bend(word: Word, y: (x: number) => number, lean: (i: number, x: number) => number) {
  const points = Array.from({ length: 25 }, (_, i) => word.width * i / 24)
    .map((x) => `${(x * 100).toFixed(1)},${(y(x) * 100).toFixed(1)}`);
  word.strings.forEach((path) => path.setAttribute('d', `M${points.join(' ')}`));
  word.flags.forEach(({ el, x }, i) => {
    el.style.translate = `0 ${(y(x) - hang(word, x)).toFixed(3)}em`;
    el.style.rotate = `${(degrees((y(x + 0.1) - y(x - 0.1)) / 0.2) + lean(i, x)).toFixed(2)}deg`;
  });
  word.el.style.setProperty('--left-end', y(0).toFixed(3));   // (the bows)
  word.el.style.setProperty('--right-end', y(word.width).toFixed(3));
}

// =====================================================
// Snow, twinkles, the rope, and the paper stars that fly off things
// =====================================================

// the same colours as the stars behind the sleigh on the landing page
const COLOURS = ['#d04a2f', '#86b06e', '#ebc079', '#fbeedd'];
const GOLD = ['#ffd34f', '#f2a41f', '#fbeedd'];

function sky(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')!;
  const paperStar = new Path2D('M0,-1 .24,-.34 .97,-.33 .4,.12 .62,.84 0,.42 -.6,.8 -.38,.14 -.95,-.3 -.25,-.32Z');
  const twinkle = new Path2D('M0,-1Q0,0 1,0Q0,0 0,1Q0,0 -1,0Q0,0 0,-1Z');
  type Star = { x: number; y: number; vx: number; vy: number; size: number; angle: number; spin: number; age: number; life: number; colour: string };
  let stars: Star[] = [];
  let flakes: { x: number; y: number; r: number; speed: number; sway: number }[] = [];
  let twinkles: { x: number; y: number; size: number; phase: number }[] = [];
  let w = 0, h = 0;

  const shape = (path: Path2D, x: number, y: number, size: number, angle: number) => {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.scale(size, size);
    ctx.fill(path);
    ctx.restore();
  };

  return {
    resize() {
      const dpr = Math.min(devicePixelRatio || 1, 1.5);
      w = canvas.clientWidth; h = canvas.clientHeight;
      canvas.width = w * dpr; canvas.height = h * dpr;
      ctx.scale(dpr, dpr);
      flakes = Array.from({ length: Math.min(160, Math.round(w * h / 8000)) }, () => {
        const near = Math.random();   // 0 = far away, 1 = close
        return { x: rand(0, w), y: rand(0, h), r: 1 + near * 2.4, speed: 0.03 + near * 0.07, sway: rand(0, 6) };
      });
      twinkles = Array.from({ length: 18 }, () => ({ x: rand(0, w), y: rand(0, h * 0.65), size: rand(4, 11), phase: rand(0, 6) }));
    },
    /** a paper star thrown from x, y, at vx, vy px a ms */
    star(x: number, y: number, vx: number, vy: number, size: number, colours = COLOURS) {
      stars.push({
        x, y, vx, vy, size, angle: rand(0, 6), spin: rand(-0.008, 0.008), age: 0, life: rand(1100, 2100),
        colour: colours[Math.floor(rand(0, colours.length))],
      });
    },
    /** red and white twine between two points, sagging a little */
    rope(x1: number, y1: number, x2: number, y2: number, width: number) {
      ctx.lineWidth = width;
      const line = new Path2D(`M${x1},${y1}Q${(x1 + x2) / 2},${(y1 + y2) / 2 + width * 3} ${x2},${y2}`);
      ctx.strokeStyle = '#fffdfd';
      ctx.stroke(line);
      ctx.strokeStyle = '#c83f34';
      ctx.setLineDash([width * 1.3, width * 1.3]);
      ctx.stroke(line);
      ctx.setLineDash([]);
    },
    /** the next frame, `ms` after the last one. amount: how much snow, 0 to 1.
     *  Returns how many paper stars are left */
    draw(ms: number, t: number, amount: number, wind: number) {
      ctx.clearRect(0, 0, w, h);
      if (amount > 0) {
        ctx.fillStyle = '#ffd34f';
        for (const s of twinkles) {   // dim most of the time, flaring up now and then
          const glow = Math.max(0, Math.sin(t / 700 + s.phase)) ** 4;
          ctx.globalAlpha = glow * amount;
          shape(twinkle, s.x, s.y, s.size * (0.5 + glow / 2), 0);
        }
        ctx.fillStyle = '#ffffff';
        for (const f of flakes) {
          f.x = (f.x + (Math.sin(t / 900 + f.sway) * 0.02 + wind * f.r * 0.3) * ms + w) % w;
          f.y = (f.y + f.speed * ms) % (h + 10);
          ctx.globalAlpha = (0.35 + f.r * 0.17) * amount;
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.r, 0, 7);
          ctx.fill();
        }
      }
      stars = stars.filter((s) => (s.age += ms) < s.life);
      for (const s of stars) {
        s.vx *= 1 - 0.0015 * ms;
        s.vy += 0.0009 * ms;
        s.x += s.vx * ms;
        s.y += s.vy * ms;
        s.angle += s.spin * ms;
        ctx.globalAlpha = clamp((s.life - s.age) / 350);
        ctx.fillStyle = s.colour;
        shape(paperStar, s.x, s.y, s.size * clamp(s.age / 90), s.angle);
      }
      ctx.globalAlpha = 1;
      return stars.length;
    },
  };
}

// =====================================================
// Playing it
// =====================================================

let abort: (() => void) | null = null;   // drops what's playing now, if anything

function play() {
  const template = document.querySelector<HTMLTemplateElement>('#christmas-message');
  const strip = document.querySelector<HTMLElement>('.page-cover');
  if (!template || !strip || abort) return;
  // by itself: the strip's been over the page from the start. When the
  // garland's pressed, it has to come down first (not mid page change)
  const covered = root.classList.contains('xmas-on');
  if (!covered && strip.matches('.dropping, .covered, .lifting')) return;

  const dialog = document.importNode(template.content, true).querySelector('dialog')!;
  const sleigh = dialog.querySelector<HTMLElement>('.xmas-sleigh')!;
  const moon = dialog.querySelector<HTMLElement>('.xmas-moon')!;
  const canvas = dialog.querySelector('canvas')!;
  const words = [...dialog.querySelectorAll<HTMLElement>('.merry-word')].map(readWord);
  // where the words end up (nowhere on pages without the garland: they fly off the top)
  const garland = [...document.querySelectorAll<HTMLElement>('.merry .merry-word')].filter((el) => el.getClientRects().length);
  document.body.append(dialog);
  dialog.showModal();

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    abort = null;
    strip.classList.remove('dropping', 'covered', 'lifting');
    strip.removeAttribute('style');
    if (!still.matches) document.body.append(canvas);   // the last stars keep falling
    window.xmas.over();
    dialog.close();
    dialog.remove();
  };
  abort = () => {   // changing page (the browser's back button)
    done = true;
    abort = null;
    dialog.remove();
    canvas.remove();
  };
  // written down once someone's really looking at it (tabs in the background get no frames)
  requestAnimationFrame(() => {
    if (!document.body.classList.contains('platform')) return;
    try { localStorage.setItem('advent-xmas', new Date().toDateString()); } catch {}
  });

  let leave = () => {};
  const began = performance.now();
  const skip = () => {
    // not while the strip's still coming down, or with the second click of a double click
    if (root.classList.contains('xmas-on') && performance.now() - began > 600) leave();
  };
  dialog.addEventListener('click', skip);
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();   // (or the browser closes it on the spot)
    skip();
  });
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); skip(); });   // Android's back button
  dialog.addEventListener('close', finish);   // (it doesn't always wait for us)
  dialog.addEventListener('wheel', (event) => event.preventDefault(), { passive: false });

  // ----- no animations: a still picture, fading in and out -----
  if (still.matches) {
    dialog.classList.add('on', 'arrived');
    const fade = (elements: Element[], opacity: number[]) =>
      Promise.all(elements.map((el) => el.animate({ opacity }, { duration: 400, fill: 'forwards' }).finished));
    // (not with class "covered": the logo and the garland fly off the page for that)
    strip.classList.remove('covered');
    Object.assign(strip.style, { visibility: 'visible', translate: 'none' });
    fade(covered ? [dialog] : [dialog, strip], [0, 1]).then(() => {
      root.classList.add('xmas-on');
      setTimeout(() => leave(), STILL);
    });
    leave = () => {
      leave = () => {};
      window.xmas.over();
      fade([dialog, strip], [1, 0]).then(() => {
        strip.getAnimations().forEach((animation) => animation.cancel());
        finish();
      });
    };
    window.xmas.playing();
    return;
  }

  // ----- the strip -----
  let t = 0;   // where we are in the timetable
  if (!covered) {
    // scrolled down a phone: there's no blue strip at the top to come from or go back to
    if (scrollY > 0) Object.assign(strip.style, { animationName: 'cover-drop-from-above', animationFillMode: 'both' });
    strip.classList.add('dropping');
    t = -900;   // about how long that takes
    strip.addEventListener('animationend', () => {
      if (done) return;
      strip.classList.replace('dropping', 'covered');
      root.classList.add('xmas-on');
    }, { once: true });
  }
  let leftAt = Infinity;   // when the message started folding away
  leave = () => {
    if (leftAt < Infinity) return;
    leftAt = t;
    for (const word of words) {
      // skipped while it's still being towed: let go of it here
      word.away = word.way * Math.max(-W, front(word, t));
      word.letGo = Math.min(word.letGo, t);
    }
    dialog.classList.add('leaving');
    strip.style.animationName = scrollY > 0 ? 'cover-lift' : '';
    strip.classList.replace('covered', 'lifting');
    strip.addEventListener('animationend', () => strip.classList.remove('lifting'), { once: true });
  };

  // ----- sizes: read at the start, and again if the window changes -----
  const air = sky(canvas);
  let W = 0, H = 0;                  // the screen
  let size = 0, tall = 0;            // the sleigh
  let moonX = 0, moonY = 0;          // the middle of the moon
  const measure = () => {
    W = dialog.clientWidth; H = dialog.clientHeight;
    size = sleigh.offsetWidth; tall = sleigh.offsetHeight;
    moonX = moon.offsetLeft + moon.offsetWidth / 2;
    moonY = moon.offsetTop + moon.offsetHeight / 2;
    const box = words[0].el.parentElement!;
    for (const word of words) {
      word.em = parseFloat(getComputedStyle(word.el).fontSize);
      word.left = box.offsetLeft + word.el.offsetLeft;
      word.top = box.offsetTop + word.el.offsetTop;
    }
    air.resize();
  };
  measure();
  addEventListener('resize', measure);

  // it waits at 0 for the pictures and the lettering (2.5 seconds at most)
  let ready = false;
  Promise.race([
    Promise.allSettled([
      ...[...dialog.querySelectorAll('img')].map((img) => img.decode()),
      document.fonts.load('700 1em Tropikal'), document.fonts.load('italic 700 1em Tarif'),
    ]),
    new Promise((ok) => setTimeout(ok, 2500)),
  ]).then(() => { ready = true; });

  // ----- towing -----
  // Everything on the rope is measured by how far it is past the place where
  // the front of the word will stop (px, along the way it's going: negative
  // until it gets there).
  // The path: up or down from the word's own height (px). It climbs gently,
  // bobbing, then pulls up and away. (MERRY is towed in lower than it'll
  // hang, or the reindeer would be off the top of the screen.)
  const path = (word: Word, past: number) => {
    const s = past / W;
    return H * ((word.way < 0 ? 0.13 : 0) - 0.1 * s - 0.16 * Math.max(0, s) ** 2 + 0.018 * Math.sin(s * 8));
  };
  const place = (word: Word) => word.left + (word.way > 0 ? word.width * word.em : 0);
  const sleighSize = (word: Word) => word.way > 0 ? 1 : 0.8;   // it comes back closer
  // px a second: as fast as it takes to let go of the word on time
  const speed = (word: Word) =>
    ((word.way > 0 ? place(word) : W - place(word)) + (HITCH * size + word.em) * sleighSize(word)) / (TOW / 1000 + 1 / COAST);
  // the front of the word: towed at that speed, then coasting into place
  const front = (word: Word, now: number) => {
    const since = (now - word.letGo) / 1000;
    return -speed(word) / COAST * (since < 0 ? 1 - COAST * since : ring(since, COAST, 5));
  };

  // puts the back of the sleigh at x, y
  const fly = (x: number, y: number, angle: number, scale: number, way: number) => {
    const [bobX, bobY] = [Math.sin(t / 90) * 1.4, Math.sin(t / 90 + 1) * H * 0.004];   // galloping
    sleigh.style.transform = `translate(${x - HITCH * size}px, ${y - tall / 2 + bobY}px) ` +
      `rotate(${angle + bobX}deg) scale(${-way * scale}, ${scale})`;
  };

  // a frame of a word: where it is, how its string bends, how its flags blow.
  // home = where the garland's own word is
  const drawWord = (word: Word, i: number, home?: DOMRect) => {
    const { el, em, way, width } = word;
    const leaving = t >= leftAt;
    const since = (t - word.letGo) / 1000;
    if (since > 3.5 && !leaving) return 0;        // hanging still by now
    const past = leaving ? word.away * way : front(word, t);
    const settled = 1 - ring(since, 5, 8);        // 0 = pulled out straight, 1 = hanging in place
    const p = leaving ? clamp((t - leftAt - i * 90) / FLY) : 0;   // on its way to the garland
    const fluttering = since < 0 ? 1 : Math.exp(-4 * since);

    bend(word, (x) => {
      const behind = way > 0 ? width - x : x;     // em behind the front of the word
      const wave = 0.2 * Math.min(1, behind / 3) * Math.sin(behind * 1.3 - t / 75);
      return mix(path(word, past - behind * em) / em + wave, hang(word, x), settled);
    }, (n, x) => {
      // the sleigh comes past again with the other word: its wind blows this one about
      const blown = i ? -1 : (t - PASSES[1]) / TOW - 0.35 - (word.left + x * em) / W * 0.75;
      const swinging = way * 30 * ring(since - n * 0.025, 2.6, 7) +
        6 * Math.sin(t / 50 + n * 2) * fluttering -
        (blown > 0 ? 16 * Math.exp(-3 * blown) * Math.sin(9 * blown) : 0);
      return swinging * (1 - p) + Math.sin(Math.PI * p) * (way * -14 + 7 * Math.sin(t / 60 + n));
    });

    // the flight: from its place here to the garland's own word, swinging
    // out to the side
    const [w, h] = [width * em, 2.2 * em];
    const [x, y] = [word.left + w / 2 + way * past, word.top + h / 2];
    const [toX, toY] = home ? [home.left + home.width / 2, home.top + home.height / 2] : [x, -h];
    const go = swoop(p);
    const arc = Math.sin(Math.PI * p);
    el.style.transform = `translate(${mix(way * past, toX - word.left - w / 2, go) + way * arc * W * 0.05}px, ${(toY - y) * go}px) ` +
      `rotate(${way * arc * -5}deg) scale(${(home ? home.width / w : 0.8) ** go})`;
    if (p > 0.05 && p < 0.95 && Math.random() < 0.7) {   // shedding gold stars
      const along = rand(-0.5, 0.5) * w * (home ? home.width / w : 1) ** go;
      air.star(mix(x, toX, go) + along, mix(y, toY, go), rand(-0.05, 0.05), rand(-0.05, 0.15), rand(4, 9), GOLD);
    }
    return p;
  };

  // a frame of the sleigh, and its rope
  const drawSleigh = () => {
    sleigh.style.visibility = 'hidden';
    words.forEach((word, i) => {
      const { em, way } = word;
      const scale = sleighSize(word);
      const since = (t - PASSES[i] - TOW) / 1000;
      const past = speed(word) * (since - 1 / COAST) + em * scale;     // the back of the sleigh
      const x = place(word) + way * past;
      const gone = way > 0 ? x > W + size * 0.1 : x < -size * 0.1;
      if (t < PASSES[i] || gone || leftAt < PASSES[i]) return;
      const y = word.top + path(word, past);
      sleigh.style.visibility = '';
      fly(x, y, way * degrees((path(word, past + 1) - path(word, past - 1)) / 2), scale, way);
      if (t >= leftAt) return;                                        // (skipped: it fades out)
      const end = past - em * scale + em * 0.12;                      // the rope's tied to the bow
      air.rope(x, y, place(word) + way * end, word.top + path(word, end), em * 0.07);
      for (let n = 0; n < 2; n++) {
        air.star(x + rand(-0.1, 0.1) * size, y + rand(-0.06, 0.1) * size, way * rand(0.05, 0.4), rand(-0.3, 0.12), rand(5, 13) * (W < 700 ? 0.7 : 1));
      }
      wind = way * 0.35;
    });
    // far away, past the moon and behind MERRY
    const p = (t - FAR) / FAR_TIME;
    if (p < 0 || p > 1 || leftAt < FAR) return;
    const far = 0.27;
    const x = mix(W + size * far, -W * 0.05, p);
    const across = (x - HITCH * size * far / 2 - moonX) / W;   // 0 = in front of the moon
    const y = moonY + H * (0.16 * across + 0.02 * Math.sin(across * 9));
    sleigh.style.visibility = '';
    sleigh.classList.add('far');
    fly(x, y, degrees(0.16 * H / W), far, -1);
    if (Math.random() < 0.35) air.star(x, y, rand(-0.02, 0.06), rand(-0.05, 0.02), rand(2, 5), GOLD);
  };

  // ----- a frame of everything -----
  let last = 0, wind = 0, arrived = false;
  const frame = (now: number) => {
    const ms = last ? Math.min(100, now - last) : 0;   // (never a big jump, like after looking at another tab)
    last = now;
    try {
      if (!done) scene(ms);
      else if (!air.draw(ms, t, 0, 0)) return canvas.remove();   // the last stars have gone too
    } catch (error) {
      finish();   // whatever went wrong, don't leave the strip over the page
      canvas.remove();
      throw error;
    }
    requestAnimationFrame(frame);
  };
  const scene = (ms: number) => {
    if (ready || t < 0 || leftAt < Infinity) t += ms;
    if (t >= END) leave();
    // where the garland is: read each time, in case the page moves (and
    // before anything here does, or the browser has to work it all out twice)
    const homes = t >= leftAt ? garland.map((el) => el.getBoundingClientRect()) : [];

    const snowing = clamp((t + 600) / 600) * clamp(1 - (t - leftAt) / 500);
    wind *= 1 - 0.002 * ms;
    air.draw(ms, t, snowing, wind);
    dialog.classList.toggle('on', t > -350 && ready);
    drawSleigh();
    const flown = words.map((word, i) => drawWord(word, i, homes[i]));

    // CHRISTMAS! has just swung into place
    if (!arrived && t > PASSES[1] + TOW + 280 && t < leftAt) {
      arrived = true;
      dialog.classList.add('arrived');
      for (const word of words) for (const { x } of word.flags) for (let n = 0; n < 4; n++) {
        const angle = rand(-Math.PI, 0);
        const power = rand(0.15, 0.75);
        air.star(word.left + x * word.em, word.top + (hang(word, x) + 0.6) * word.em, Math.cos(angle) * power, Math.sin(angle) * power, rand(5, 14) * (W < 700 ? 0.7 : 1));
      }
    }
    // both words are home
    if (flown.every((p) => p === 1)) land();
  };

  // the garland takes over from the big words, its flags at the same point
  // of their sway, then a gust runs along it
  const land = () => {
    const sway = (el: Element) => el.getAnimations().find((a) => (a as CSSAnimation).animationName === 'merry-sway');
    garland.forEach((el, i) => el.querySelectorAll('.merry-flag').forEach((flag, n) => {
      const [here, there] = [sway(words[i].flags[n].el), sway(flag)];
      if (here && there) there.currentTime = here.currentTime;
      flag.animate([
        {}, { rotate: 'calc(var(--tilt) - 11deg)', offset: 0.3 }, { rotate: 'calc(var(--tilt) + 6deg)', offset: 0.65 }, {},
      ], { duration: 700, delay: (i * 5 + n) * 35, easing: 'ease-in-out' });
      const box = flag.getBoundingClientRect();
      air.star(box.left + box.width / 2, box.top, rand(-0.12, 0.12), rand(-0.3, -0.05), rand(4, 9), GOLD);
    }));
    removeEventListener('resize', measure);
    finish();
  };

  words.forEach((word, i) => drawWord(word, i));   // (out of sight, before anything's drawn)
  drawSleigh();
  requestAnimationFrame(frame);
  window.xmas.playing();
}

// ----- when -----
document.addEventListener('click', (event) => {
  if ((event.target as Element).closest('.merry')) play();
});
const byItself = () => { if (root.classList.contains('xmas-on')) play(); };
document.addEventListener('astro:before-swap', () => abort?.());
document.addEventListener('astro:after-swap', byItself);   // (after ChristmasMessage.astro has decided)
byItself();
