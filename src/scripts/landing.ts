// The landing page's code. index.astro loads it once the HTML is ready.
import { edgeWobble, itemJiggle, touchPop } from './pool';
import { animateLogo, type Play, type Pose } from './logo';

// set by the small inline script at the top of index.astro, which runs first
declare const heroDeadline: number;
declare const heroFallback: ReturnType<typeof setTimeout> | undefined;

// =====================================================
// Hero parallax: mouse movement + scrolling
// =====================================================

const hero = document.querySelector<HTMLElement>('.hero')!;
const title = hero.querySelector<HTMLElement>('.hero-title')!;
const layers = [...hero.querySelectorAll<HTMLImageElement>('.layer')];
// anything else in the hero with data-scroll (e.g. the sign-up bar) also
// lags behind while scrolling, like the layers. No mouse movement.
const scrollers = [...hero.querySelectorAll<HTMLElement>('[data-scroll]:not(.layer)')];
// how far each of those may drift before it would reach the torn edge of
// the next section (worked out in updateScales, on load and resize)
let room = scrollers.map(() => Infinity);
const tornBelow = document.querySelector<HTMLElement>('.torn-top');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

// Measure the glide in viewport pixels, leaving the title’s CSS scale intact.
async function enterLogo() {
  const root = document.documentElement;

  const logo = title.querySelector('.hero-logo')!;
  const signup = hero.querySelector('.signup')!;
  if (!root.classList.contains('entering')) return;
  root.classList.remove('entering');
  if (scrollY || signup.matches(':focus-within')) return;

  const box = logo.getBoundingClientRect();
  const x = innerWidth / 2 - box.left - box.width / 2;
  const y = Math.min(innerHeight, hero.clientHeight) / 2 - box.top - box.height / 2;
  const zoom = Math.min(1.65, innerWidth * .89 / box.width, innerHeight * .85 / box.height);
  if (zoom <= 1) return;

  const duration = 1150;
  const center = `${x}px ${y}px`;
  const glide = 'cubic-bezier(.65,0,.15,1)';
  const out = 'cubic-bezier(.18,.8,.25,1)';
  const animations: Animation[] = [];
  const play: Play = (element, frames, options = {}) => {
    animations.push(element.animate(frames, { duration, ...options }));
  };

  play(title, [
    { translate: center, opacity: 0, easing: out },
    { translate: center, opacity: 1, offset: .14 },
    { translate: center, offset: .38, easing: glide },
    { translate: '0px 0px' }
  ]);
  const pose: Pose = (offset, scale, angle, easing) => ({
    offset, transform: `rotate(${angle}deg) scale(${scale})`, easing
  });
  play(logo, [
    pose(0, zoom * .93, 0, out),
    pose(.38, zoom, 0, glide),
    pose(1, 1, 0, 'linear')
  ]);

  const restore = animateLogo(logo, play, pose, out);
  play(signup, [{opacity:0, transform:'translateY(12px)'}, {opacity:1, transform:'none'}],
    {delay: duration * .48, duration: 290, easing: out, fill:'backwards'});
  const start = duration * .77;
  title.querySelectorAll('.tag-line').forEach((line, i) => {
    play(line, [
      {opacity:0, transform:'translate(-.35em, .48em) rotate(2deg)'},
      {opacity:1, transform:'none'}
    ], {delay: start + i * 95, duration: 315, easing: out, fill:'backwards'});
  });
  play(title.querySelector('.big')!, [
    pose(0,.74,-9,out), pose(.62,1.07,2,'ease-in-out'), pose(1,1,0,'linear')
  ], {delay: start, duration: 325, fill:'backwards'});
  const finish = () => animations.forEach(animation => animation.finish());
  window.addEventListener('resize', finish);
  signup.addEventListener('focusin', finish);
  await Promise.allSettled(animations.map(animation => animation.finished));
  restore();
  animations.forEach(animation => animation.cancel());
  window.removeEventListener('resize', finish);
  signup.removeEventListener('focusin', finish);
}

async function waitForHero() {
  clearTimeout(heroFallback);
  const assets: Promise<unknown>[] = [...hero.querySelectorAll('img')].map(image => image.decode());
  for (const element of hero.querySelectorAll('.hero-tagline, .signup-bar input, .signup-bar button, .signup-who, .signup-continue')) {
    const style = getComputedStyle(element);
    assets.push(document.fonts.load(`${style.fontStyle} ${style.fontWeight} 16px ${style.fontFamily}`));
  }

  // A failed asset shouldn't skip the others. All share one deadline.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, Math.max(0, heroDeadline - performance.now()));
  });
  await Promise.race([Promise.allSettled(assets), timeout]);
  clearTimeout(timer);
}

let playing = false;
async function startIntro() {
  if (reduceMotion) return;
  playing = true;
  try {
    await waitForHero();
    await enterLogo();
  } finally {
    playing = false;
    document.documentElement.classList.remove('entering');
  }
}
const introDone = startIntro();

// ---- Settings ----
const TITLE_DEPTH = 3.5; // mouse only, just below the sky’s 4px
const VERTICAL = 0.5; // up/down mouse movement, compared to left/right
const SAFETY = 6;     // extra pixels of cover on each edge, just in case
const EASE = 0.08;    // how quickly layers follow the mouse (0-1)

// ---- State ----
// Mouse position from -1 to 1. Y rests at -1 (= top), where the top
// of the art is fully visible.
let targetX = 0, targetY = -1;
let currentX = 0, currentY = -1;
let scrolled = 0;                  // px scrolled past the top of the hero
let scales = layers.map(() => 1);  // zoom per layer (see updateScales)
let running = false;

// ---- Size the hero to the shape of the art (taken from the sky layer) ----
function fitToArt() {
  const sky = layers[0];
  if (sky.naturalWidth) {
    hero.style.aspectRatio = `${sky.naturalWidth} / ${sky.naturalHeight}`;
  }
  updateScales();
}

// A layer that moves needs a tiny bit of zoom so its edge never slides
// into view. This works out the smallest zoom each layer needs.
function updateScales() {
  const w = hero.clientWidth, h = hero.clientHeight;
  if (!w || !h) return;
  // room below each drifting element: hero bottom, minus the torn edge
  // that overlaps it, minus a small gap. offsetTop/offsetHeight ignore the
  // drift itself, so this is measured from the element's resting spot.
  const edge = tornBelow ? -parseFloat(getComputedStyle(tornBelow).marginTop) || 0 : 0;
  // the gap to keep above the edge is --drift-gap in style.css
  room = scrollers.map((el) => {
    const gap = parseFloat(getComputedStyle(el).getPropertyValue('--drift-gap')) || 8;
    return Math.max(0, h - edge - (el.offsetTop + el.offsetHeight) - gap);
  });

  scales = layers.map((layer) => {
    if (reduceMotion) return 1;
    const depth = Number(layer.dataset.depth);
    const side = depth + SAFETY;               // room to move left & right
    const bottom = depth * VERTICAL + SAFETY;  // room to move up
    return 1 + Math.max((2 * side) / w, bottom / h);
  });
  render();
}

// ---- Draw the layers in their current positions ----
function render() {
  // The title drifts less than the sky (4px). Keep transform separate
  // from the entrance's translate so the glide lands without a jump.
  const driftX = -currentX * TITLE_DEPTH;
  const driftY = -((currentY + 1) / 2) * TITLE_DEPTH * VERTICAL;
  title.style.transform = `translate3d(${driftX}px, ${driftY}px, 0)`;

  layers.forEach((layer, i) => {
    const depth = Number(layer.dataset.depth);
    const lag = Number(layer.dataset.scroll || 0);

    const x = -currentX * depth;
    // mouse: layers only ever move UP from the top edge, never down
    const mouseY = -((currentY + 1) / 2) * depth * VERTICAL;
    // scroll: far layers rise more slowly than the page. Their top edge
    // is above the screen by then, so no gap can show.
    const scrollY = scrolled * lag;

    layer.style.transform =
      `translate3d(${x}px, ${mouseY + scrollY}px, 0) scale(${scales[i]})`;
  });

  // (data-max = the furthest it may drift, in px)
  scrollers.forEach((el, i) => {
    // drift, but never past data-max or into the torn edge below
    const y = Math.min(scrolled * Number(el.dataset.scroll), Number(el.dataset.max || Infinity), room[i]);
    const value = `0 ${Math.round(y)}px`;
    if (el.style.translate !== value) el.style.translate = value;  // only touch it when it changes
  });
}

// ---- Animation loop (only runs while something is moving) ----
function tick() {
  currentX += (targetX - currentX) * EASE;
  currentY += (targetY - currentY) * EASE;
  render();

  const moving =
    Math.abs(targetX - currentX) > 0.001 || Math.abs(targetY - currentY) > 0.001;
  if (moving) requestAnimationFrame(tick);
  else running = false;
}

function start() {
  if (!running) {
    running = true;
    requestAnimationFrame(tick);
  }
}

// ---- Wire everything up ----
layers.forEach((layer) => {
  if (layer.complete) fitToArt();
  else layer.addEventListener('load', fitToArt);
});
new ResizeObserver(updateScales).observe(hero);

if (!reduceMotion) {
  // Keep the hit area stationary while the ribbon and boxes move.
  const giftTouch = title.querySelector<HTMLButtonElement>('.gift-touch')!;
  const parcels = title.querySelector('.logo-parcels')!;
  giftTouch.hidden = false;
  const bounceGifts = (event: MouseEvent) => {
    if (playing || parcels.getAnimations().length) return;
    const box = giftTouch.getBoundingClientRect();
    const tilt = event.clientX > box.left + box.width / 2 ? -2 : 2;
    parcels.animate([
      { transform: 'none', easing: 'cubic-bezier(.2,.8,.3,1)' },
      { transform: `translateY(-10%) rotate(${tilt}deg)`, offset: .38, easing: 'ease-in' },
      { transform: 'scale(1.01,.97)', offset: .72, easing: 'ease-out' },
      { transform: 'none' }
    ], { duration: 380 });
  }
  giftTouch.addEventListener('pointerenter', event => {
    if (event.pointerType === 'mouse') bounceGifts(event);
  });
  giftTouch.addEventListener('click', bounceGifts);

  hero.addEventListener('mousemove', (e) => {
    const rect = hero.getBoundingClientRect();
    targetX = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
    targetY = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
    start();
  });

  hero.addEventListener('mouseleave', () => {
    targetX = 0;
    targetY = -1;
    start();
  });

  addEventListener('scroll', () => {
    // only matters while the hero is on screen
    const s = Math.min(Math.max(scrollY, 0), hero.offsetHeight);
    if (s !== scrolled) {
      scrolled = s;
      start();
    }
  }, { passive: true });
}

// =====================================================
// Footer: show a maker's name when hovering their picture
// =====================================================
const makerName = document.querySelector('.maker-name');

document.querySelectorAll<HTMLElement>('.makers li').forEach((person) => {
  if (!makerName) return;
  const show = () => { makerName.textContent = person.dataset.name ?? ''; };
  const hide = () => { makerName.innerHTML = '&nbsp;'; };
  person.addEventListener('mouseenter', show);
  person.addEventListener('mouseleave', hide);
  person.addEventListener('focus', show);  // keyboard users too
  person.addEventListener('blur', hide);
});

// =====================================================
// Prizes: the pool edges wobble where the mouse crosses them, items
// swiped through jiggle, and on touch screens the item under your finger
// pops up. The same code runs on the prizes page (src/scripts/pool.ts).
// =====================================================
edgeWobble([...document.querySelectorAll<SVGPathElement>('.puddle-svg path')]);
itemJiggle([...document.querySelectorAll<HTMLElement>('.pool-item')]);
const pool = document.querySelector<HTMLElement>('.pool-items');
if (pool) touchPop(pool, '.pool-item');
const stickers = document.querySelector<HTMLElement>('.bonus-stickers');
if (stickers) touchPop(stickers, '.pool-item');

// =====================================================
// Snow: a subtle snowfall over the hero
// =====================================================
(function snow() {
  const DENSITY = 0.00006;  // flakes per pixel of hero area (more = busier)
  const MAX_FLAKES = 160;   // cap, so huge screens don't get too many
  const SIZE = [0.8, 2.6];  // smallest and biggest flake radius, in px
  const SPEED = [0.25, 0.9];// slowest and fastest fall, in px per frame
  const OPACITY = 0.7;      // how visible the biggest flakes are (0-1)

  const found = document.querySelector<HTMLCanvasElement>('.hero .snow');
  if (!found || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const canvas = found;
  const ctx = canvas.getContext('2d')!;
  const hero = canvas.parentElement!;
  type Flake = ReturnType<typeof makeFlake>;
  let w = 0, h = 0, flakes: Flake[] = [], visible = true, running = false;

  const rand = (a: number, b: number) => a + Math.random() * (b - a);

  function makeFlake(anywhere: boolean) {
    const depth = Math.random();             // 0 = far away, 1 = close
    return {
      x: rand(0, w),
      y: anywhere ? rand(0, h) : rand(-20, -5),
      r: SIZE[0] + depth * (SIZE[1] - SIZE[0]),
      vy: SPEED[0] + depth * (SPEED[1] - SPEED[0]),
      sway: rand(0, Math.PI * 2),            // where it is in its side-to-side drift
      swaySpeed: rand(0.005, 0.02),
      swayWidth: rand(0.2, 0.7),
      alpha: OPACITY * (0.35 + depth * 0.65),
    };
  }

  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    w = hero.clientWidth; h = hero.clientHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = Math.min(MAX_FLAKES, Math.round(w * h * DENSITY));
    while (flakes.length < count) flakes.push(makeFlake(true));
    flakes.length = count;
  }

  function frame() {
    if (!visible) { running = false; return; }
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#ffffff';
    for (const f of flakes) {
      f.sway += f.swaySpeed;
      f.x += Math.sin(f.sway) * f.swayWidth;
      f.y += f.vy;
      if (f.y > h + 5 || f.x < -10 || f.x > w + 10) Object.assign(f, makeFlake(false));
      ctx.globalAlpha = f.alpha;
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }
    requestAnimationFrame(frame);
  }

  function start() {
    if (!running && visible) { running = true; requestAnimationFrame(frame); }
  }

  new ResizeObserver(resize).observe(hero);
  // only animate while the hero is on screen (saves battery)
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    start();
  }).observe(hero);
  resize();
  start();
})();


// Speech bubble above the sign-up: shows one message, pops it away,
// then pops back with the next one. Times are in milliseconds.
(function bubbleMessages() {
  const found = document.querySelector('.signup-bubble');
  if (!found) return;
  const bubble = found;
  const messages = [...bubble.querySelectorAll<HTMLElement>('.bubble-msg')];
  const SHOW = 6000;   // how long each message stays
  const HIDDEN = 600; // how long the bubble is gone between messages
  const FADE = 400;    // matches the transition in style.css
  let i = 0;

  function next() {
    messages.forEach((m, k) => { m.hidden = k !== i; });
    bubble.classList.add('show');
    if (messages.length === 1 || reduceMotion) return;
    setTimeout(() => {
      bubble.classList.remove('show');
      setTimeout(() => {
        i = (i + 1) % messages.length;
        next();
      }, FADE + HIDDEN);
    }, SHOW);
  }

  setTimeout(next, 600);  // first pop-in, shortly after the page loads
})();

// =====================================================
// Sign-up form: send the browser's time zone along; it's saved on the
// account (missions themselves open at midnight ET for everyone).
// =====================================================
const tzField = document.querySelector<HTMLInputElement>('.signup input[name="tz"]');
if (tzField) tzField.value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

// =====================================================
// RSVPs (before the platform opens the form posts to the landing page):
// send it in the background and swap in the thanks, so the page (and its
// animations) don't start over. Organisers' emails go off to sign in.
// =====================================================
const rsvpForm = document.querySelector<HTMLFormElement>('form.signup[method="post"]');
rsvpForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = rsvpForm;
  const bar = form.querySelector<HTMLElement>('.signup-bar')!;
  const input = form.querySelector<HTMLInputElement>('input[name="email"]')!;
  const button = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  button.disabled = true;
  try {
    const response = await fetch(form.action, {
      method: 'POST',
      body: new FormData(form),
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`RSVP failed (${response.status})`);
    const result: { status: 'thanks' | 'invalid' | 'signin'; url: string } = await response.json();
    if (result.status === 'signin') {
      location.href = result.url;
    } else if (result.status === 'thanks') {
      const thanks = document.createElement('p');
      thanks.className = 'signup-who signup-done';
      thanks.setAttribute('role', 'status');
      thanks.textContent = "You're on the list! See you on Dec 15.";
      bar.replaceChildren(thanks);
    } else {
      input.value = '';
      input.placeholder = "That email didn't work, try again";
      input.focus();
    }
  } catch {
    // didn't work in the background: send it the normal way instead
    form.submit();
  } finally {
    button.disabled = false;
  }
});

// =====================================================
// Prefill: if the visitor is signed in to Hack Club Auth, fill the email
// box with their address and play a light sweep across it. Hack Club Auth
// only answers this origin (advent.hackclub.com), so it does nothing
// locally. Never overwrites something the visitor has started typing.
// =====================================================
(async function prefillEmail() {
  const form = document.querySelector<HTMLFormElement>('form.signup[data-whoami]');
  const input = form?.querySelector<HTMLInputElement>('input[name="email"]');
  if (!form || !input) return;
  try {
    const response = await fetch(form.dataset.whoami!, {
      credentials: 'include',
      signal: AbortSignal.timeout(3000),
    });
    const who: { signed_in: boolean; email: string | null } = await response.json();
    if (!who.signed_in || !who.email) return;
    await introDone.catch(() => {}); // fill it in once the box has appeared
    if (input.value) return;
    input.value = who.email;
    const bar = input.closest<HTMLElement>('.signup-bar')!;
    bar.classList.remove('prefilled');
    void bar.offsetWidth; // restart the sweep if it already ran
    bar.classList.add('prefilled');
  } catch {
    // not allowed here, timed out or offline: leave the box empty
  }
})();

// Collapse FAQ answers on phones and restore them on wider screens.
const phone = matchMedia('(max-width: 700px)');
const questions = [...document.querySelectorAll<HTMLElement>('.faq-box h3')];

function updateFaqLayout() {
  for (const heading of questions) {
    const answer = heading.nextElementSibling as HTMLElement;
    const label = heading.querySelector('i')!;
    if (!phone.matches) {
      heading.replaceChildren(label);
      answer.hidden = false;
      continue;
    }
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.append(label);
    heading.replaceChildren(toggle);
    answer.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    toggle.onclick = () => {
      answer.hidden = !answer.hidden;
      toggle.setAttribute('aria-expanded', String(!answer.hidden));
    };
  }
}
updateFaqLayout();
phone.addEventListener('change', updateFaqLayout);
