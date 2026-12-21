/// <reference types="youtube" />
// The platform's music player. It plays the YouTube playlist set at /admin
// through a hidden YouTube player, and the player's own buttons, track
// name and progress bar (in src/layouts/Platform.astro) drive it. The songs
// play in a random order, shuffled afresh each time the platform loads.
//
// The music doesn't start by itself: it waits for you to press play.
// It uses youtube-nocookie.com. The player element is kept across page
// changes (transition:persist), so this runs once and the music carries on.

// what YouTube's player API script adds to the page
declare global {
  interface Window {
    YT?: typeof YT;
    onYouTubeIframeAPIReady?: () => void;
  }
}
export {};

const PLAY_ICON = 'M2 0V22L20 11Z';
const PAUSE_ICON = 'M1 0H8V22H1ZM12 0H19V22H12Z';
// set while someone has paused the music (nothing reads it since autoplay
// was removed; kept so it's easy to bring back)
const PAUSED_KEY = 'advent-music-paused';
// the volume (0-100) and mute someone chose, remembered in this browser
const VOLUME_KEY = 'advent-music-volume';
const MUTED_KEY = 'advent-music-muted';
const DEFAULT_VOLUME = 70;

const root = document.querySelector<HTMLElement>('.player[data-playlist]');
const playlist = root?.dataset.playlist;

if (root && playlist && !root.dataset.ready) {
  root.dataset.ready = 'true';

  const track = root.querySelector<HTMLElement>('.player-track')!;
  const artist = root.querySelector<HTMLElement>('.player-artist')!;
  const art = root.querySelector<HTMLImageElement>('.player-art img')!;
  const seekBar = root.querySelector<HTMLElement>('[data-player-seek]')!;
  const bar = seekBar.querySelector<HTMLElement>('span')!;
  const volumeRow = root.querySelector<HTMLElement>('.player-volume')!;
  const volumeBar = root.querySelector<HTMLElement>('[data-player-volume]')!;
  const volumeFill = volumeBar.querySelector<HTMLElement>('span')!;
  const muteButton = root.querySelector<HTMLButtonElement>('[data-player="mute"]')!;
  const toggle = root.querySelector<HTMLButtonElement>('[data-player="toggle"]')!;
  const icon = toggle.querySelector('path')!;
  const mount = root.querySelector<HTMLElement>('.player-youtube > div')!;

  let player: YT.Player | null = null;
  let loading: Promise<YT.Player> | null = null;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let seeking = false; // while the song bar is being dragged
  let started = false; // whether a song has been picked yet

  // The songs play in a shuffled order, made fresh on each visit: `order`
  // holds the playlist's song numbers shuffled, and `at` is where we are in
  // it. (YouTube's own setShuffle is unreliable, so we keep the order here.)
  let order: number[] = [];
  let at = 0;
  // set while we've asked YouTube for a song and it hasn't started playing it
  let asked = false;
  function shuffled(): number[] {
    const songs = player?.getPlaylist()?.length ?? 0;
    if (order.length !== songs) {
      order = Array.from({ length: songs }, (_, i) => i);
      for (let i = songs - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      at = 0;
    }
    return order;
  }

  // play: the first time, start on the shuffled order's first song
  function play(yt: YT.Player) {
    if (started) return yt.playVideo();
    started = true;
    const songs = shuffled();
    if (!songs.length) return yt.playVideo();
    asked = true;
    yt.playVideoAt(songs[at]);
  }

  let volume = Number(localStorage.getItem(VOLUME_KEY) ?? DEFAULT_VOLUME);
  if (!Number.isFinite(volume)) volume = DEFAULT_VOLUME;
  let muted = localStorage.getItem(MUTED_KEY) === '1';

  // show the volume and mute state, and send them to YouTube
  function applyVolume() {
    volumeFill.style.width = `${volume}%`;
    volumeBar.setAttribute('aria-valuenow', String(Math.round(volume)));
    volumeRow.classList.toggle('muted', muted || volume === 0);
    muteButton.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    if (!player) return;
    player.setVolume(volume);
    if (muted) player.mute();
    else player.unMute();
  }
  applyVolume();

  // the play/pause icon, changed straight away when a button is pressed
  // (YouTube takes a moment to report back, which felt like a delay)
  function showPlaying(playing: boolean) {
    icon.setAttribute('d', playing ? PAUSE_ICON : PLAY_ICON);
    toggle.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    // the snowman dances while it plays (platform.css, src/scripts/alive.ts)
    document.documentElement.dataset.music = playing ? 'playing' : '';
  }

  // click or drag along a bar: calls change() with 0 to 1 as it moves
  function draggable(el: HTMLElement, change: (fraction: number, done: boolean) => void) {
    const at = (event: PointerEvent) => {
      const box = el.getBoundingClientRect();
      return Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    };
    el.addEventListener('pointerdown', (event) => {
      if (el.closest('.off')) return;
      event.preventDefault();
      el.setPointerCapture(event.pointerId);
      change(at(event), false);
      const move = (e: PointerEvent) => change(at(e), false);
      const up = (e: PointerEvent) => {
        change(at(e), true);
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    });
    // keyboard: arrow keys move it by 5%
    el.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const now = Number(el.getAttribute('aria-valuenow') ?? 0) / 100;
      change(Math.min(1, Math.max(0, now + (event.key === 'ArrowRight' ? 0.05 : -0.05))), true);
    });
  }

  // load YouTube's player API once, then make the hidden player
  function load(): Promise<YT.Player> {
    loading ??= new Promise((resolve) => {
      const create = () => {
        const yt = new YT.Player(mount, {
          host: 'https://www.youtube-nocookie.com',
          width: 1,
          height: 1,
          playerVars: { listType: 'playlist', list: playlist, controls: 0, playsinline: 1 },
          events: {
            onReady: () => {
              player = yt;
              yt.setLoop(true);
              applyVolume();
              resolve(yt);
            },
            onStateChange: (event) => {
              const playing = event.data === YT.PlayerState.PLAYING;
              const ours = !order.length || yt.getPlaylistIndex() === order[at];
              if (event.data === YT.PlayerState.ENDED) {
                // a song finished: move on to the next in the shuffled order
                skip(1);
              } else if (!ours && !asked) {
                // YouTube moved on to the playlist's next song by itself (it
                // does this when a song ends, often without saying ENDED):
                // go to the next song in the shuffled order instead
                skip(1);
              } else if (!ours && playing) {
                // YouTube started a different song from the one we asked for
                yt.playVideoAt(order[at]);
              } else if (ours && playing) {
                asked = false;
              }
              update();
            },
            // a song that can't be played here (removed, or not allowed in
            // other sites): skip it
            onError: () => skip(1),
          },
        });
      };
      if (window.YT?.Player) return create();
      window.onYouTubeIframeAPIReady = create;
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      document.head.append(script);
    });
    return loading;
  }

  // the album art: the song's YouTube thumbnail (for YouTube Music songs it's
  // the album cover). The old one stays until the new one has loaded, and the
  // music note shows if there isn't one.
  function showArt(id: string | undefined) {
    if (!id || id === art.dataset.video) return;
    art.dataset.video = id;
    const next = new Image();
    next.onload = () => {
      if (art.dataset.video !== id) return; // the song changed again meanwhile
      art.src = next.src;
      art.hidden = false;
    };
    next.onerror = () => {
      if (art.dataset.video === id) art.hidden = true;
    };
    next.src = `https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`;
  }

  // show the current song, play/pause icon and progress
  function update() {
    if (!player) return;
    const state = player.getPlayerState();
    const playing = state === YT.PlayerState.PLAYING;
    // still loading the next bit counts as playing, so the icon doesn't flicker
    showPlaying(playing || state === YT.PlayerState.BUFFERING);

    const data = player.getVideoData();
    if (data?.title) {
      track.textContent = data.title;
      artist.textContent = data.author.replace(/ - Topic$/, '');
    }
    showArt(data?.video_id);

    const duration = player.getDuration();
    if (!seeking) {
      const percent = duration ? Math.min(100, (player.getCurrentTime() / duration) * 100) : 0;
      bar.style.width = `${percent}%`;
      seekBar.setAttribute('aria-valuenow', String(Math.round(percent)));
    }

    clearInterval(ticker);
    if (playing) ticker = setInterval(update, 500);
  }

  root.addEventListener('click', async (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-player]');
    if (!button) return;
    if (button.dataset.player === 'mute') {
      muted = !muted;
      // unmuting at zero volume would still be silent: bring it back up
      if (!muted && volume === 0) volume = DEFAULT_VOLUME;
      localStorage.setItem(MUTED_KEY, muted ? '1' : '');
      localStorage.setItem(VOLUME_KEY, String(volume));
      applyVolume();
      return;
    }
    // switch the play/pause icon right away, before YouTube catches up
    if (button.dataset.player === 'toggle' && player) {
      showPlaying(player.getPlayerState() !== YT.PlayerState.PLAYING);
    }
    const starting = !player;
    if (starting) artist.textContent = 'Loading…';
    const yt = await load();
    switch (button.dataset.player) {
      case 'toggle':
        if (yt.getPlayerState() === YT.PlayerState.PLAYING) {
          yt.pauseVideo();
          localStorage.setItem(PAUSED_KEY, '1');
        } else {
          play(yt);
          localStorage.removeItem(PAUSED_KEY);
        }
        break;
      case 'prev':
        // like most players: back to the start, or the previous song if
        // we're already near the start
        if (yt.getCurrentTime() > 3) yt.seekTo(0, true);
        else skip(-1);
        break;
      case 'next':
        skip(1);
        break;
    }
    if (starting && button.dataset.player !== 'toggle') play(yt);
  });

  // go to the next (1) or previous (-1) song in the shuffled order, wrapping
  // round, so after the last song comes the first, and before the first the last
  function skip(step: 1 | -1) {
    if (!player) return;
    const songs = shuffled();
    if (!songs.length) return step === 1 ? player.nextVideo() : player.previousVideo();
    started = true;
    asked = true;
    at = (at + step + songs.length) % songs.length;
    player.playVideoAt(songs[at]);
  }

  // the song bar: jump to wherever it's clicked (or dragged to)
  draggable(seekBar, async (fraction, done) => {
    seeking = !done;
    bar.style.width = `${fraction * 100}%`;
    seekBar.setAttribute('aria-valuenow', String(Math.round(fraction * 100)));
    if (!player) return;
    const duration = player.getDuration();
    if (!duration) return;
    // while dragging, only the bar moves; the song jumps when you let go
    // (and straight away for a click)
    if (done) player.seekTo(fraction * duration, true);
  });

  // the volume bar
  draggable(volumeBar, (fraction, done) => {
    volume = Math.round(fraction * 100);
    muted = volume === 0;
    applyVolume();
    if (done) {
      localStorage.setItem(VOLUME_KEY, String(volume));
      localStorage.setItem(MUTED_KEY, muted ? '1' : '');
    }
  });

  // No autoplay: the music only starts when you press play (or ⏭ / ⏮).
}
