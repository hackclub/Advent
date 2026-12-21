// The Advent logo's entrance (the SVG is src/components/AdventLogo.astro):
// the lettering is written on in pen order, the hat drops on, the star
// spins in and the presents pop up. The landing page plays it as the logo
// glides into place (src/scripts/landing.ts); the platform plays it as the
// page loads (src/layouts/Platform.astro).

// Reveal the lettering in pen order, then leave the original paths unmasked.
export type Play = (element: Element, frames: Keyframe[], options?: KeyframeAnimationOptions) => void;
export type Pose = (offset: number, scale: number, angle: number, easing: string) => Keyframe;

export function animateLogo(logo: Element, play: Play, pose: Pose, out: string) {
  const ink = logo.querySelector('.logo-ink')!;
  ink.setAttribute('mask', 'url(#pen)');
  const strokes = [...logo.querySelectorAll<SVGGeometryElement>('[data-start]')];
  let inkEnd = 0;
  strokes.forEach(stroke => {
    const delay = Number(stroke.dataset.start);
    const duration = Number(stroke.dataset.time);
    inkEnd = Math.max(inkEnd, delay + duration);
    const length = Math.ceil(stroke.getTotalLength()) + 2;
    stroke.style.strokeDasharray = String(length);
    play(stroke, [{strokeDashoffset: length}, {strokeDashoffset: 0}], {
      delay, duration,
      easing: stroke.dataset.easing || 'linear',
      fill: 'both'
    });
  });
  // Clear any subpixel gaps in the trace once the flourish finishes.
  play(logo.querySelector('.ink-finish')!, [{opacity:0}, {opacity:1}], {delay: inkEnd, duration: 35, fill:'forwards'});

  play(logo.querySelector('.logo-star')!, [pose(0,0,-32,out), pose(.6,1.09,4,'ease-in-out'), pose(1,1,0,'linear')],
    {delay: 85, duration: 390, fill:'backwards'});

  play(logo.querySelector('.logo-cap')!, [
    {transform:'translateY(-36%) rotate(14deg)', opacity:0, easing:'cubic-bezier(.3,0,.6,1)'},
    {transform:'translateY(4%) rotate(-6deg) scale(1.04,.92)', opacity:1, offset:.38, easing:out},
    {transform:'translateY(-9%) rotate(5deg) scale(.98,1.04)', offset:.59, easing:'ease-in'},
    {transform:'translateY(1.5%) rotate(-2deg) scale(1.01,.98)', offset:.77, easing:out},
    {transform:'translateY(-1.5%) rotate(1deg)', offset:.88, easing:'ease-in-out'},
    {transform:'none'}
  ], {duration: 620, delay: 25, fill:'backwards'});

  play(logo.querySelector('.logo-parcels')!, [
    {opacity:0, transform:'translateY(30%) scale(.86)', easing:out},
    {opacity:1, transform:'translateY(-5%) scale(1.03)', offset:.62, easing:'ease-in-out'},
    {transform:'none'}
  ], {delay: 235, duration: 310, fill:'backwards'});

  const glint = document.createElement('span');
  glint.className = 'star-glint';
  logo.append(glint);
  play(glint, [pose(0,0,-45,out), pose(.45,1,0,'ease-in'), pose(1,0,45,'linear')],
    {delay: 290, duration: 340, fill:'both'});
  return () => {
    ink.removeAttribute('mask');
    glint.remove();
  };
}
