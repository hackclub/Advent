// Little signs of life on the platform (styles: "Signs of life" at the end
// of platform.css). src/layouts/Platform.astro loads it, so it runs once:
// the pages change without reloading, and astro:page-load sets up each one.
//
// - The snowman above "Days complete" talks: lines picked for what's going
//   on (time left, today's door, how many days are done, the music), then
//   jokes and tips. Click him and he hops.
// - He dances while the music plays, and notes drift up from the player.
// - The first time the platform loads, the side columns arrive one after
//   another, the days complete count up and the events come in one by one.
// - Light snow falls behind everything; on the Gift shop's night sky, stars
//   twinkle too.
// - Toys: click the menu's bow to spin it, the Santa hat to swing it.
// - Back on the calendar after shipping a mission: the snowman cheers and
//   that day's door sparkles. (This browser remembers which days it has
//   already seen shipped, so it only happens once per day.)
// - Gold stars twinkle round today's door until it's opened.
//
// Nothing moves for people who've turned off animations (the snowman still
// talks, with a plain fade).

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const OUT = 'cubic-bezier(.18,.8,.25,1)';
const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];
const shuffle = <T>(list: T[]) => list
  .map((item) => [Math.random(), item] as const)
  .sort((a, b) => a[0] - b[0])
  .map(([, item]) => item);
// on screen right now (not hidden by display, visibility or opacity)
const shown = (el: Element | null): el is HTMLElement =>
  !!el && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
// on the page at all (display only). As the page first loads, the side
// columns are briefly invisible (visibility: hidden, until the logo's script
// removes "logo-entering"), so setting up can't go by shown()
const laidOut = (el: Element | null): el is HTMLElement => !!el && el.checkVisibility();

// =====================================================
// The talking snowman
// =====================================================

const SHOW = 6500;    // how long each line stays up (ms)
const QUIET = 9000;   // how long he's quiet between lines
const FIRST = 2600;   // his first line, after the page has settled

// said in between the lines about what's going on (3 a round, at random)
const CHATTER = [
  'What do snowmen eat for lunch? Iceberg-ers!',
  'Is it cold in here, or is it just me?',
  "I'd give you a high five, but… twig arms.",
  'Small ships count. Ship something today!',
  'Stuck? Ask for help on the Hack Club Slack!',
  'Have you peeked in the Gift shop yet?',
  'My carrot nose is 100% organic.',
  'Tip: you can click me. Gently!',
];
// when he's clicked
const POKES = ['Hey, that tickles!', 'Careful, I melt easily!', 'Brrr!', 'Boop!', 'Watch the carrot!'];

// says a line now (set up for each page that has the snowman)
let say: ((line: string, cheer?: boolean) => void) | null = null;

function snowman(signal: AbortSignal) {
  say = null;
  const card = document.querySelector<HTMLElement>('.progress-card');
  const figure = card?.querySelector<HTMLElement>('.snowman');
  const bubble = card?.querySelector<HTMLElement>('.snowman-bubble');
  if (!card || !figure || !bubble) return;
  const text = bubble.querySelector('p')!;
  let timer = 0;
  let queue: string[] = [];

  // the lines about what's going on come first, then some chatter
  function lines() {
    const done = Number(card!.dataset.done);
    const total = Number(card!.dataset.total);
    const urgent: string[] = [];
    const chat: string[] = [];

    // all day on 25 December
    const today = new Date();
    if (today.getMonth() === 11 && today.getDate() === 25) urgent.push('Merry Christmas! I got you some snow.');
    // the "MERRY CHRISTMAS!" flags (src/components/Christmas.astro)
    if (document.querySelector('.merry')) chat.push('Press the flags up there to call the sleigh back!');

    const countdown = document.querySelector<HTMLElement>('.calendar-countdown');
    if (countdown) {
      const left = new Date(countdown.dataset.until!).getTime() - Date.now();
      const hours = Math.floor(left / 3_600_000);
      const day = countdown.dataset.day;
      if (countdown.dataset.kind === 'ends') {
        if (left < 3_600_000) urgent.push(`Under an hour left on Day ${day}. Go go go!`);
        else if (hours < 6) urgent.push(`Only ${hours} hours left to ship Day ${day}!`);
      } else if (left > 0) {
        chat.push(`Day ${day} opens in ${hours >= 1 ? `${hours} hour${hours === 1 ? '' : 's'}` : 'under an hour'}. I can't wait!`);
      }
    }
    if (document.querySelector('.door-today:not(.door-past):not(.opened)')) urgent.push("Psst… open today's door!");

    if (done === 0) chat.push('Your first mission is waiting for you!');
    else if (done >= total) chat.push(`All ${total} days done. You're a legend!`);
    else chat.push(`${done} down, ${total - done} to go!`);
    chat.push(document.documentElement.dataset.music === 'playing'
      ? 'Ooh, I love this song!'
      : 'Press play on the music. I dare you.');

    return [...urgent, ...shuffle([...chat, ...shuffle(CHATTER).slice(0, 3)])];
  }

  // the bubble sits above his head; on short screens (or a long line) it
  // could reach the logo, so it moves down just enough to stay under it
  function clearOfLogo() {
    bubble!.style.translate = '';
    const logo = document.querySelector('.dash-logo')?.getBoundingClientRect();
    if (!logo) return;
    // its bottom edge doesn't move as it pops in (it grows from there)
    const top = bubble!.getBoundingClientRect().bottom - bubble!.offsetHeight;
    const overlap = logo.bottom + 8 - top;
    if (overlap > 0) bubble!.style.translate = `0 ${overlap}px`;
  }

  function next() {
    // not on screen (the Gift shop hides the card, phones fold things away):
    // stay quiet and look again later
    if (!shown(card!)) {
      timer = window.setTimeout(next, QUIET);
      return;
    }
    if (!queue.length) queue = lines();
    speak(queue.shift()!);
  }

  function speak(line: string, cheer = false) {
    clearTimeout(timer);
    const show = () => {
      text.textContent = line;
      bubble!.classList.add('show');
      clearOfLogo();
      timer = window.setTimeout(() => {
        bubble!.classList.remove('show');
        timer = window.setTimeout(next, QUIET);
      }, SHOW);
    };
    // already talking: the bubble pops away first, then back with the new line
    if (bubble!.classList.contains('show')) {
      bubble!.classList.remove('show');
      timer = window.setTimeout(show, 300);
    } else {
      show();
    }
    if (cheer) hop(figure!, 3);
  }

  timer = window.setTimeout(next, FIRST);
  figure.addEventListener('click', () => {
    hop(figure, 1);
    speak(pick(POKES));
  }, { signal });
  signal.addEventListener('abort', () => clearTimeout(timer));
  say = speak;
}

// a little jump (squashes before and after), `times` in a row
function hop(figure: HTMLElement, times: number) {
  if (reduceMotion) return;
  figure.animate([
    { translate: '0 0', scale: '1 1' },
    { translate: '0 0', scale: '1.08 0.9', offset: 0.15, easing: 'ease-out' },
    { translate: '0 -22%', scale: '0.95 1.06', offset: 0.5, easing: 'ease-in' },
    { translate: '0 0', scale: '1.06 0.94', offset: 0.85 },
    { translate: '0 0', scale: '1 1' },
  ], { duration: 520, iterations: times });
}

// =====================================================
// Music notes drift up from the player while it plays
// (the snowman's dance is CSS: html[data-music="playing"], set by player.ts)
// =====================================================

function notes() {
  if (reduceMotion) return;
  setInterval(() => {
    if (document.hidden || document.documentElement.dataset.music !== 'playing') return;
    if (!document.body.classList.contains('platform')) return;   // not in the admin sidebar
    // the player, or on phones the round corner button it folds into
    const from = [...document.querySelectorAll('.player, .corner-toggle')].find(shown);
    if (!from) return;
    const box = from.getBoundingClientRect();
    const note = document.createElement('span');
    note.className = 'music-note';
    note.textContent = Math.random() < 0.5 ? '♪' : '♫';
    note.setAttribute('aria-hidden', 'true');
    note.style.left = `${box.left + box.width * (0.15 + Math.random() * 0.7)}px`;
    note.style.top = `${box.top}px`;
    document.body.append(note);
    const drift = (Math.random() - 0.5) * 50;
    note.animate([
      { opacity: 0, transform: 'translate(-50%, 0) scale(0.6)' },
      { opacity: 1, offset: 0.2 },
      { opacity: 0, transform: `translate(calc(-50% + ${drift}px), -70px) scale(1.1) rotate(${drift / 2}deg)` },
    ], { duration: 2400, easing: 'ease-out' }).finished.then(() => note.remove());
  }, 750);
}

// =====================================================
// The first load: the side columns arrive one after another
// (until then, platform.css hides them while <html> has "logo-entering")
// =====================================================

// (not when arriving from /admin, which doesn't load the page afresh)
let entered = document.readyState === 'complete';
function enter() {
  if (entered) return;
  entered = true;
  if (reduceMotion || document.body.classList.contains('platform-mission')) return;

  const START = 300;   // after the logo has started writing
  const STEP = 110;    // between each card
  const cards = ['.progress-card', '.menu', '.dash-left .player', '.events', '.profile-wrap']
    .map((selector) => document.querySelector(selector))
    .filter(laidOut);
  cards.forEach((card, i) => {
    card.animate([
      { opacity: 0, transform: 'translateY(24px) scale(0.96)' },
      { opacity: 1, transform: 'none' },
    ], { duration: 550, delay: START + i * STEP, easing: OUT, fill: 'backwards' });
  });

  // the events, one by one, once their card is in
  const events = document.querySelector('.events');
  const after = START + Math.max(0, cards.indexOf(events as HTMLElement)) * STEP + 250;
  document.querySelectorAll('.events-list li').forEach((item, i) => {
    item.animate([
      { opacity: 0, transform: 'translateX(-10px)' },
      { opacity: 1, transform: 'none' },
    ], { duration: 400, delay: after + i * 90, easing: OUT, fill: 'backwards' });
  });

  // the days complete count up from 0, with a little pop at the end
  const count = document.querySelector<HTMLElement>('.progress-count span');
  const days = Number(count?.textContent);
  if (count && days > 0) {
    count.textContent = '0';
    const begin = performance.now() + START + 250;
    const LENGTH = 150 * days + 300;
    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - begin) / LENGTH));
      count.textContent = String(Math.round(days * (1 - (1 - t) ** 3)));
      if (t < 1) return requestAnimationFrame(step);
      count.parentElement!.animate([{ scale: '1.15' }, { scale: '1' }], { duration: 350, easing: OUT });
    };
    requestAnimationFrame(step);
  }
}

// =====================================================
// Snow behind everything (and twinkling stars on the Gift shop's night sky)
// =====================================================

function snow() {
  if (reduceMotion) return;
  // found again on each page: /admin has no snow, so going there and back makes a new canvas
  let canvas: HTMLCanvasElement | null = null;
  let ctx: CanvasRenderingContext2D;
  const rand = (a: number, b: number) => a + Math.random() * (b - a);
  type Flake = { x: number; y: number; r: number; vy: number; sway: number; swaySpeed: number; alpha: number };
  type Star = { x: number; y: number; size: number; phase: number; speed: number };
  let w = 0, h = 0;
  let flakes: Flake[] = [];
  let stars: Star[] = [];
  let on = false, night = false, running = false, last = 0;

  const flake = (anywhere: boolean): Flake => {
    const depth = Math.random();   // 0 = far away, 1 = close
    return {
      x: rand(0, w), y: anywhere ? rand(0, h) : rand(-20, -5),
      r: 0.8 + depth * 1.8,
      vy: 0.2 + depth * 0.45,          // px per frame (at 60 frames a second)
      sway: rand(0, Math.PI * 2), swaySpeed: rand(0.004, 0.015),
      alpha: 0.2 + depth * 0.4,
    };
  };

  function resize() {
    if (!canvas) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    w = innerWidth; h = innerHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = Math.min(70, Math.round((w * h) / 22000));
    while (flakes.length < count) flakes.push(flake(true));
    flakes.length = count;
    stars = Array.from({ length: Math.round((w * h) / 45000) }, () => ({
      x: rand(0, w), y: rand(0, h), size: rand(2, 4.5), phase: rand(0, Math.PI * 2), speed: rand(0.6, 1.4),
    }));
  }

  // a four-pointed sparkle
  function sparkle(x: number, y: number, size: number) {
    ctx.beginPath();
    ctx.moveTo(x, y - size);
    ctx.quadraticCurveTo(x, y, x + size, y);
    ctx.quadraticCurveTo(x, y, x, y + size);
    ctx.quadraticCurveTo(x, y, x - size, y);
    ctx.quadraticCurveTo(x, y, x, y - size);
    ctx.fill();
  }

  function frame(now: number) {
    if (!on) { running = false; return; }
    const dt = Math.min(3, last ? (now - last) / 16.7 : 1);
    last = now;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#fffbea';
    if (night) {
      // each star is dim most of the time and flares up now and then
      for (const s of stars) {
        const glow = Math.max(0, Math.sin(now / 1000 * s.speed + s.phase)) ** 4;
        if (glow < 0.02) continue;
        ctx.globalAlpha = glow * 0.9;
        sparkle(s.x, s.y, s.size * (0.6 + glow * 0.4));
      }
    }
    ctx.fillStyle = '#ffffff';
    for (const f of flakes) {
      f.sway += f.swaySpeed * dt;
      f.x += Math.sin(f.sway) * 0.35 * dt;
      f.y += f.vy * dt;
      if (f.y > h + 5 || f.x < -10 || f.x > w + 10) Object.assign(f, flake(false));
      ctx.globalAlpha = f.alpha;
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }
    requestAnimationFrame(frame);
  }

  addEventListener('resize', resize);
  // each page: no snow on mission pages (they're beige, and scroll)
  document.addEventListener('astro:page-load', () => {
    const found = document.querySelector<HTMLCanvasElement>('.platform-snow');
    if (found !== canvas) {
      canvas = found;
      if (canvas) {
        ctx = canvas.getContext('2d')!;
        resize();
      }
    }
    if (!canvas) { on = false; return; }
    on = !document.body.classList.contains('platform-mission');
    night = document.body.classList.contains('platform-prizes');
    canvas.hidden = !on;
    if (on && !running) { running = true; last = 0; requestAnimationFrame(frame); }
  });
}

// =====================================================
// Toys: the menu's bow spins, the Santa hat swings
// =====================================================

function toys() {
  if (reduceMotion) return;
  document.addEventListener('click', (event) => {
    const target = event.target as Element;
    const bow = target.closest('.menu-bow');
    if (bow) {
      bow.animate([
        { rotate: '-1deg', scale: '1' },
        { rotate: '379deg', scale: '1.15', offset: 0.7, easing: 'ease-in-out' },
        { rotate: '359deg', scale: '1' },
      ], { duration: 900, easing: OUT });
    }
    const hat = target.closest('.profile-hat');
    if (hat) {
      hat.animate([
        { rotate: '0deg' }, { rotate: '-16deg' }, { rotate: '11deg' }, { rotate: '-7deg' },
        { rotate: '4deg' }, { rotate: '-2deg' }, { rotate: '0deg' },
      ], { duration: 1100, easing: 'ease-out' });
    }
  });
}

// =====================================================
// Back on the calendar after shipping: the snowman cheers, the door sparkles
// =====================================================

const SEEN_KEY = 'advent-seen-shipped';

function celebrate(signal: AbortSignal) {
  if (!document.querySelector('.calendar-window')) return;
  const shipped = [...document.querySelectorAll<HTMLElement>('.door-shipped')].map((door) => door.dataset.day!);
  let seen: string[] | null = null;
  try {
    seen = JSON.parse(localStorage.getItem(SEEN_KEY) ?? 'null');
    localStorage.setItem(SEEN_KEY, JSON.stringify(shipped));
  } catch {}
  // the first visit in this browser: nothing to compare with yet
  if (!Array.isArray(seen)) return;
  const day = shipped.filter((d) => !seen!.includes(d)).at(-1);
  if (!day) return;
  const door = document.querySelector<HTMLElement>(`.door-shipped[data-day="${day}"]`)!;

  const cheer = () => {
    if (signal.aborted) return;
    say?.(`Woohoo! Day ${day} shipped!`, true);
    if (reduceMotion) return;
    door.classList.add('door-celebrate');
    // (the door's stripes fire animationend too, so check it's this one)
    const done = (event: AnimationEvent) => {
      if (event.animationName !== 'door-cheer') return;
      door.classList.remove('door-celebrate');
      door.removeEventListener('animationend', done);
    };
    door.addEventListener('animationend', done, { signal });
    burst(door);
  };
  // wait until the opening run has opened its door
  if (door.classList.contains('opened')) return void setTimeout(cheer, 400);
  const watch = new MutationObserver(() => {
    if (!door.classList.contains('opened')) return;
    watch.disconnect();
    setTimeout(cheer, 500);
  });
  watch.observe(door, { attributes: true, attributeFilter: ['class'] });
  signal.addEventListener('abort', () => watch.disconnect());
}

// confetti and sparkles bursting out of the door (only if it's on screen:
// on phones the calendar is zoomed in on today's door)
function burst(door: HTMLElement) {
  const box = door.getBoundingClientRect();
  const view = document.querySelector('.calendar-window')!.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  if (x < view.left || x > view.right || y < view.top || y > view.bottom) return;
  const COLOURS = ['#c83f34', '#fbeedd', '#f2c14e', '#5f9e4f', '#ffffff'];
  for (let i = 0; i < 18; i++) {
    const bit = document.createElement('span');
    bit.className = i % 3 ? 'confetti' : 'confetti confetti-star';
    bit.setAttribute('aria-hidden', 'true');
    bit.style.left = `${x}px`;
    bit.style.top = `${y}px`;
    bit.style.background = pick(COLOURS);
    document.body.append(bit);
    const angle = (i / 18) * Math.PI * 2 + Math.random() * 0.4;
    const far = 50 + Math.random() * Math.max(70, box.width * 0.6);
    const spin = (Math.random() - 0.5) * 720;
    bit.animate([
      { transform: 'translate(-50%, -50%) scale(0.4) rotate(0deg)', opacity: 1 },
      { transform: `translate(calc(-50% + ${Math.cos(angle) * far}px), calc(-50% + ${Math.sin(angle) * far}px)) scale(1) rotate(${spin / 2}deg)`, opacity: 1, offset: 0.6 },
      { transform: `translate(calc(-50% + ${Math.cos(angle) * far * 1.15}px), calc(-50% + ${Math.sin(angle) * far * 1.15 + 30}px)) scale(0.8) rotate(${spin}deg)`, opacity: 0 },
    ], { duration: 1100 + Math.random() * 300, easing: OUT }).finished.then(() => bit.remove());
  }
}

// =====================================================
// Sparkles round today's door, until it's opened
// =====================================================

// Little gold stars that twinkle along the door's edges and float outwards,
// on top of its glow
// ("door-waiting" in platform.css). On phones they go round the zoomed
// window instead, once the zoom is over, like the glow. They sit in the
// calendar rather than the door, which would cut them off.
function sparkles() {
  if (reduceMotion) return;
  setInterval(() => {
    if (document.hidden) return;
    const door = document.querySelector('.door-waiting:not(.opened)');
    const calendar = document.querySelector('.calendar');
    if (!door || !calendar) return;
    const zoomed = document.querySelector('.calendar-zoomed');
    if (zoomed && !zoomed.classList.contains('calendar-settled')) return;   // still zooming in
    const box = (zoomed ?? door).getBoundingClientRect();
    const from = calendar.getBoundingClientRect();
    // a random spot along the edge (longer sides get more), and which way is
    // out from there
    let along = Math.random() * 2 * (box.width + box.height);
    let x: number, y: number, out: [number, number];
    if (along < box.width) [x, y, out] = [along, 0, [0, -1]];
    else if ((along -= box.width) < box.height) [x, y, out] = [box.width, along, [1, 0]];
    else if ((along -= box.height) < box.width) [x, y, out] = [along, box.height, [0, 1]];
    else [x, y, out] = [0, along - box.width, [-1, 0]];
    const size = (zoomed ? 20 : 15) + Math.random() * 14;
    const far = 6 + Math.random() * 14;
    // phones: the door nearly fills the screen, so stars stay inside it (one
    // poking out would let the page scroll sideways)
    if (zoomed) {
      const room = size * 0.7;   // half a star, a bit more as it turns
      x = Math.min(Math.max(x, room - box.left), document.documentElement.clientWidth - room - box.left);
      out[0] = 0;
    }
    const at = (share: number) => `translate(calc(-50% + ${out[0] * far * share}px), calc(-50% + ${out[1] * far * share}px))`;

    const star = document.createElement('span');
    star.className = 'door-sparkle';
    star.setAttribute('aria-hidden', 'true');
    star.style.width = star.style.height = `${size}px`;
    star.style.left = `${box.left - from.left + x}px`;
    star.style.top = `${box.top - from.top + y}px`;
    calendar.append(star);
    star.animate([
      { opacity: 0, transform: `${at(0)} scale(0) rotate(-30deg)` },
      { opacity: 1, transform: `${at(0.35)} scale(1) rotate(-6deg)`, offset: 0.3 },
      { opacity: 1, transform: `${at(0.7)} scale(0.9) rotate(8deg)`, offset: 0.65 },
      { opacity: 0, transform: `${at(1)} scale(0) rotate(30deg)` },
    ], { duration: 1400 + Math.random() * 800 }).finished.then(() => star.remove(), () => {});
  }, 260);
}

// =====================================================

let page: AbortController | null = null;
document.addEventListener('astro:page-load', () => {
  page?.abort();
  page = new AbortController();
  snowman(page.signal);
  enter();
  celebrate(page.signal);
});
notes();
snow();
toys();
sparkles();
