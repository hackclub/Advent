/// <reference types="youtube" />
// The platform's music player. It plays the YouTube playlist set at /admin
// through a hidden YouTube player, and the player's own buttons, track
// name and progress bar (src/components/Player.astro) drive it. The songs
// play in a random order, shuffled afresh each time the music is loaded.
//
// There's one music session in the whole browser, however many tabs are
// open. One tab, the "host", has the YouTube player; the players in the
// other tabs show what it's playing, and their buttons control it:
// - The host is whichever tab holds the browser's LOCK (Web Locks API: only
//   one tab can, and it's let go when the tab closes or refreshes). A tab
//   asks for it when you use its player and there's no host.
// - Tabs talk over a BroadcastChannel: the host sends the song and how far
//   through it is, the others send it what was pressed.
// - The host also saves the song (SONG_KEY). When it closes or refreshes the
//   music pauses, and pressing play in any tab carries on from there (or
//   starts a random song, if that one has left the playlist).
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
// the volume (0-100) and mute someone chose, remembered in this browser
const VOLUME_KEY = 'advent-music-volume';
const MUTED_KEY = 'advent-music-muted';
const DEFAULT_VOLUME = 70;
// the song the session is on and how far through it
const SONG_KEY = 'advent-music-song';
type Song = { id: string; time: number; duration: number; title: string; artist: string };

// the lock the host holds, and the channel the tabs talk over
const LOCK = 'advent-music';
const CHANNEL = 'advent-music';
const ANSWER_WAIT = 1500; // a host that doesn't answer in this long (ms) is stuck: take over
type Action = 'play' | 'pause' | 'prev' | 'next' | 'seek';   // seek: to `value`, 0 to 1
type Message =
  | { type: 'hello' }                                            // a new tab: what's playing?
  | { type: 'state'; song: Song | null; playing: boolean }       // from the host
  | { type: 'command'; id: string; action: Action; value: number } // to the host
  | { type: 'ack'; id: string }                                  // the host got it
  | { type: 'volume'; volume: number; muted: boolean };          // changed in any tab

function savedSong(): Song | null {
  try {
    const song = JSON.parse(localStorage.getItem(SONG_KEY) ?? 'null');
    return song && typeof song.id === 'string' && Number.isFinite(song.time) && Number.isFinite(song.duration) ? song : null;
  } catch {
    return null;
  }
}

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

  const channel = new BroadcastChannel(CHANNEL);
  const send = (message: Message) => channel.postMessage(message);

  // =====================================================
  // What the player shows (the same in every tab)
  // =====================================================

  let song = savedSong();   // the song the session is on
  let playing = false;
  let heard = 0;            // when `song` was last up to date (performance.now())
  let seeking = false;      // while the song bar is being dragged

  // the play/pause icon, changed straight away when a button is pressed
  // (YouTube takes a moment to report back, which felt like a delay)
  function showPlaying(now: boolean) {
    playing = now;
    icon.setAttribute('d', playing ? PAUSE_ICON : PLAY_ICON);
    toggle.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    // the snowman dances while it plays (platform.css, src/scripts/alive.ts)
    document.documentElement.dataset.music = playing ? 'playing' : '';
  }

  function showProgress(time: number, duration: number) {
    if (seeking) return;
    const percent = duration ? Math.min(100, (time / duration) * 100) : 0;
    bar.style.width = `${percent}%`;
    seekBar.setAttribute('aria-valuenow', String(Math.round(percent)));
  }

  function showSong() {
    heard = performance.now();
    if (!song) return;
    track.textContent = song.title;
    artist.textContent = song.artist;
    showArt(song.id);
    showProgress(song.time, song.duration);
  }

  // the album art: the song's YouTube thumbnail (for YouTube Music songs it's
  // the album cover). The old one stays until the new one has loaded, and the
  // music note shows if there isn't one.
  function showArt(id: string) {
    if (id === art.dataset.video) return;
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

  // =====================================================
  // The host: the tab with the YouTube player
  // =====================================================

  let hosting = false;
  let claiming: Promise<boolean> | null = null;
  let player: YT.Player | null = null;
  let loading: Promise<YT.Player> | null = null;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let wanted = false;  // whether it should play once YouTube has loaded
  let started = false; // whether a song has been picked yet

  // The songs play in a shuffled order: `order` holds the playlist's song
  // numbers shuffled, and `at` is where we are in it. (YouTube's own
  // setShuffle is unreliable, so we keep the order here.)
  let order: number[] = [];
  let at = 0;
  // set while we've asked YouTube for a song and it hasn't started playing it
  let asked = false;
  // the saved song, until it's playing again where it was
  let resume: Song | null = null;
  let sought = false; // whether we've jumped to that place yet

  // become the host, if there isn't one (or with force, even if there is)
  function claim(force = false): Promise<boolean> {
    if (hosting) return Promise.resolve(true);
    claiming ??= new Promise<boolean>((resolve) => {
      const start = () => {
        hosting = true;
        // carry on with the session's song, where the last host left it
        resume = savedSong();
        sought = started = asked = wanted = false;
        order = [];
        resolve(true);
      };
      if (!navigator.locks) return start();   // a very old browser: each tab for itself
      navigator.locks
        .request(LOCK, force ? { steal: true } : { ifAvailable: true }, (lock) => {
          if (!lock) return resolve(false);
          start();
          return new Promise<void>(() => {});   // hold it until the tab closes
        })
        // another tab took over (this one had stopped answering): go quiet
        .catch(() => {
          hosting = wanted = false;
          clearInterval(ticker);
          player?.pauseVideo();
          resolve(false);
        });
    }).finally(() => (claiming = null));
    return claiming;
  }

  // tell the other tabs what's playing
  function publish() {
    if (hosting) send({ type: 'state', song, playing });
  }

  function save() {
    try {
      localStorage.setItem(SONG_KEY, JSON.stringify(song));
    } catch {
      // can't be remembered: the next host starts afresh
    }
  }

  function shuffled(): number[] {
    const ids = player?.getPlaylist() ?? [];
    if (order.length !== ids.length) {
      order = ids.map((_, i) => i);
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      at = 0;
      // carrying on from the last host: that song goes first. If it isn't in
      // the playlist any more, forget it: the first song is a random one
      if (resume) {
        const first = ids.indexOf(resume.id);
        if (first === -1) resume = null;
        else {
          order.splice(order.indexOf(first), 1);
          order.unshift(first);
        }
      }
    }
    return order;
  }

  // play: the first time, start on the shuffled order's first song
  function play(yt: YT.Player) {
    if (started) return yt.playVideo();
    started = true;
    const songs = shuffled();
    if (!songs.length) {
      resume = null;
      return yt.playVideo();
    }
    asked = true;
    // silent until it's back where it was, so you don't hear the song's start
    if (resume) yt.mute();
    yt.playVideoAt(songs[at]);
  }

  // go to the next (1) or previous (-1) song in the shuffled order, wrapping
  // round, so after the last song comes the first, and before the first the last
  function skip(step: 1 | -1) {
    if (!player || !hosting) return;
    const songs = shuffled();
    if (!songs.length) return step === 1 ? player.nextVideo() : player.previousVideo();
    endResume();
    started = true;
    asked = true;
    at = (at + step + songs.length) % songs.length;
    player.playVideoAt(songs[at]);
  }

  // stop carrying on from the saved place (it's done, or you picked
  // something else), and bring the sound back
  function endResume() {
    if (!resume) return;
    resume = null;
    applyVolume();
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
              if (!hosting) return;
              const now = event.data === YT.PlayerState.PLAYING;
              const ours = !order.length || yt.getPlaylistIndex() === order[at];
              if (event.data === YT.PlayerState.ENDED) {
                // a song finished: move on to the next in the shuffled order
                skip(1);
              } else if (!ours && !asked) {
                // YouTube moved on to the playlist's next song by itself (it
                // does this when a song ends, often without saying ENDED):
                // go to the next song in the shuffled order instead
                skip(1);
              } else if (!ours && now) {
                // YouTube started a different song from the one we asked for
                yt.playVideoAt(order[at]);
              } else if (ours && now) {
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

  // read what YouTube is doing: show it here, save it and tell the other tabs
  function update() {
    if (!player || !hosting) return;
    const state = player.getPlayerState();
    const now = state === YT.PlayerState.PLAYING;
    // still loading (YouTube, a song or the next bit) counts as playing
    showPlaying(now || state === YT.PlayerState.BUFFERING || (wanted && (asked || !started)));
    clearInterval(ticker);
    if (now) ticker = setInterval(update, 500);

    // carrying on from the saved place: once the song is playing, jump there.
    // Until it gets there, keep showing that place
    if (resume) {
      if (!now || asked) return publish();
      if (!sought && resume.time > player.getCurrentTime() + 1) {
        sought = true;
        player.seekTo(resume.time, true);
        return publish();
      }
      endResume();
    }

    const data = player.getVideoData();
    const changing = asked && player.getPlaylistIndex() !== order[at];
    if (data?.title && started && !changing) {
      song = {
        id: data.video_id,
        time: asked ? 0 : player.getCurrentTime(),
        duration: player.getDuration(),
        title: data.title,
        artist: data.author.replace(/ - Topic$/, ''),
      };
      showSong();
      if (!asked) save();
    }
    publish();
  }

  // do what was pressed, in this tab or another
  async function run(action: Action, value: number) {
    if (action === 'pause') {
      wanted = false;
      if (started) player?.pauseVideo();
      showPlaying(false);
      return publish();
    }
    if (action === 'seek') {
      if (!song) return;
      song = { ...song, time: value * song.duration };
      if (started && player) {
        endResume();
        player.seekTo(song.time, true);
      } else if (resume) {
        resume.time = song.time;   // not playing yet: it'll start from there
      }
      showSong();
      save();
      return publish();
    }

    wanted = true;
    if (!player) artist.textContent = 'Loading…';
    showPlaying(true);
    publish();
    const yt = await load();
    if (!hosting || !wanted) {   // paused (or another tab took over) meanwhile
      showSong();
      return;
    }
    if (action === 'play') play(yt);
    else if (action === 'next') skip(1);
    // like most players: back to the start, or the previous song if we're
    // already near the start
    else if (!started && resume && resume.time > 3) {
      resume.time = 0;
      play(yt);
    } else if (started && yt.getCurrentTime() > 3) {
      endResume();
      yt.seekTo(0, true);
      yt.playVideo();
    } else skip(-1);
  }

  // =====================================================
  // Between the tabs
  // =====================================================

  const answers = new Map<string, () => void>();   // commands waiting for the host's ack

  // something was pressed in this tab: do it here if this is the host (or
  // there's none yet, so it becomes it), or tell the host
  async function command(action: Action, value = 0) {
    if (await claim()) return run(action, value);
    const id = crypto.randomUUID();
    const answered = await new Promise<boolean>((resolve) => {
      answers.set(id, () => resolve(true));
      setTimeout(() => resolve(false), ANSWER_WAIT);
      send({ type: 'command', id, action, value });
    });
    answers.delete(id);
    if (!answered && (await claim(true))) run(action, value);
  }

  channel.addEventListener('message', ({ data }: MessageEvent<Message>) => {
    switch (data.type) {
      case 'hello':
        return publish();
      case 'command':
        if (!hosting) return;
        send({ type: 'ack', id: data.id });
        run(data.action, data.value);
        return;
      case 'ack':
        return answers.get(data.id)?.();
      case 'state':
        if (hosting) return;
        song = data.song;
        showPlaying(data.playing);
        showSong();
        return;
      case 'volume':
        volume = data.volume;
        muted = data.muted;
        applyVolume();
    }
  });

  // the other tabs: the bar moves along between the host's messages (a
  // background tab may only send one a minute). If it's gone quiet, check
  // there's still a host: one that crashed couldn't say so
  setInterval(async () => {
    if (hosting || !playing || !song) return;
    const quiet = performance.now() - heard;
    showProgress(song.time + quiet / 1000, song.duration);
    if (quiet < 3000 || !navigator.locks) return;
    const { held } = await navigator.locks.query();
    if (!hosting && !held?.some((lock) => lock.name === LOCK)) {
      showPlaying(false);
      song = savedSong();
      showSong();
    }
  }, 500);

  // the host is closing or refreshing: the music stops with it
  addEventListener('pagehide', () => {
    if (!hosting) return;
    if (song && player && started && !asked && !resume) {
      song.time = player.getCurrentTime();
      save();
    }
    send({ type: 'state', song, playing: false });
  });
  // back to a page the browser had put to sleep: catch up
  addEventListener('pageshow', (event) => {
    if (!event.persisted || hosting) return;
    song = savedSong();
    showPlaying(false);
    showSong();
    send({ type: 'hello' });
  });

  // =====================================================
  // The controls
  // =====================================================

  let volume = Number(localStorage.getItem(VOLUME_KEY) ?? DEFAULT_VOLUME);
  if (!Number.isFinite(volume)) volume = DEFAULT_VOLUME;
  let muted = localStorage.getItem(MUTED_KEY) === '1';

  // show the volume and mute state, and (in the host) send them to YouTube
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

  // the volume was changed in this tab: it's the same in all of them
  function changeVolume(remember: boolean) {
    applyVolume();
    send({ type: 'volume', volume, muted });
    if (!remember) return;
    localStorage.setItem(VOLUME_KEY, String(volume));
    localStorage.setItem(MUTED_KEY, muted ? '1' : '');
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

  root.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('[data-player]');
    switch (button?.dataset.player) {
      case 'mute':
        muted = !muted;
        // unmuting at zero volume would still be silent: bring it back up
        if (!muted && volume === 0) volume = DEFAULT_VOLUME;
        return changeVolume(true);
      case 'toggle': {
        const action = playing ? 'pause' : 'play';
        showPlaying(!playing);   // right away, before the music catches up
        command(action);
        return;
      }
      case 'prev':
      case 'next':
        command(button.dataset.player as Action);
    }
  });

  // the song bar: jump to wherever it's clicked (or dragged to). While
  // dragging, only the bar moves; the song jumps when you let go (and
  // straight away for a click)
  draggable(seekBar, (fraction, done) => {
    if (!song) return;
    seeking = false;
    showProgress(fraction, 1);
    seeking = !done;
    if (!done) return;
    song = { ...song, time: fraction * song.duration };
    heard = performance.now();
    command('seek', fraction);
  });

  // the volume bar
  draggable(volumeBar, (fraction, done) => {
    volume = Math.round(fraction * 100);
    muted = volume === 0;
    changeVolume(done);
  });

  // show the session's song straight away, and ask if a host is playing it
  // (no autoplay: the music only starts when you press play, or ⏭ / ⏮)
  applyVolume();
  showSong();
  send({ type: 'hello' });
}
