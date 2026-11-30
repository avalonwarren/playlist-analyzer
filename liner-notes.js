const $ = id => document.getElementById(id);
const bands = [
  ['Sub bass', 20, 60], ['Bass', 60, 250], ['Low mids', 250, 500],
  ['Mids', 500, 2000], ['Upper mids', 2000, 4000], ['Treble', 4000, 20000]
];
const demo = [
  'Grimes — Oblivion | dreamy, driving',
  'Crystal Castles — Vanished | dark, driving',
  'Massive Attack — Teardrop | dreamy, reflective',
  'Portishead — Roads | dark, reflective',
  'Beach House — Space Song | dreamy, reflective',
  'Grimes — Genesis | dreamy, driving'
].join('\n');

function cleanTrackText(text) {
  return text.trim()
    .replace(/\s+\d{1,3}:\d{2}\s*$/, '')
    .replace(/^(?:[\[\](){}*=♫♪•:]+\s*|\d{1,3}\s+[.:=]?\s+|\[\d{1,3}\s+)+/u, '')
    .trim();
}

function parseTracks(text) {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).flatMap(line => {
    const [track, ...tags] = line.split('|');
    // Prefer the importer's canonical separator, even if a noisy field contains a hyphen.
    const separator = track.match(/\s*—\s*|\s+–\s+|\s+-\s+/);
    const left = separator ? cleanTrackText(track.slice(0, separator.index)) : '';
    const right = cleanTrackText(separator ? track.slice(separator.index + separator[0].length) : track);
    const title = right || left;
    if (!/[\p{L}\p{N}]/u.test(title)) return [];
    return [{
      artist: right && /[\p{L}\p{N}]/u.test(left) ? left : '',
      title,
      tags: [...new Set(tags.join(',').split(',').map(tag => tag.trim().toLowerCase()).filter(Boolean))]
    }];
  });
}

function spectrum(real) {
  const n = real.length;
  const imag = new Float64Array(n);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j ^= bit;
    if (i < j) [real[i], real[j]] = [real[j], real[i]];
  }
  for (let size = 2; size <= n; size *= 2) {
    for (let offset = 0; offset < size / 2; offset++) {
      const phase = -2 * Math.PI * offset / size;
      const cosine = Math.cos(phase);
      const sine = Math.sin(phase);
      for (let left = offset; left < n; left += size) {
        const right = left + size / 2;
        const re = real[right] * cosine - imag[right] * sine;
        const im = real[right] * sine + imag[right] * cosine;
        real[right] = real[left] - re;
        imag[right] = imag[left] - im;
        real[left] += re;
        imag[left] += im;
      }
    }
  }
  return Array.from(real.subarray(0, n / 2), (value, i) => value ** 2 + imag[i] ** 2);
}

function measure(buffer) {
  const size = 8192;
  const powers = bands.map(() => 0);
  const frames = Math.min(96, Math.max(1, Math.floor(buffer.length / size)));
  const channels = Array.from({length: buffer.numberOfChannels}, (_, i) => buffer.getChannelData(i));
  const window = Array.from({length: size}, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / (size - 1)));
  const indices = bands.map(([, low, high]) => [
    Math.ceil(low * size / buffer.sampleRate), Math.min(size / 2, Math.ceil(high * size / buffer.sampleRate))
  ]);
  const levels = [];
  let weightedHz = 0;
  let spectralPower = 0;
  for (let frame = 0; frame < frames; frame++) {
    const start = Math.floor((frame + .5) / frames * Math.max(0, buffer.length - size));
    let level = 0;
    for (const channel of channels) {
      const samples = Float64Array.from(window, (weight, i) => weight * (channel[start + i] ?? 0));
      for (const sample of samples) level += sample ** 2;
      const power = spectrum(samples);
      indices.forEach(([low, high], band) => {
        for (let i = low; i < high; i++) {
          powers[band] += power[i];
          spectralPower += power[i];
          weightedHz += power[i] * i * buffer.sampleRate / size;
        }
      });
    }
    levels.push(10 * Math.log10(Math.max(1e-12, level / (size * channels.length))));
  }
  const total = powers.reduce((a, b) => a + b, 0);
  if (total < 1e-8) throw new Error('No usable signal.');
  const chronological = levels.slice();
  const sections = [0, 1, 2].map(section => {
    const start = Math.floor(section * frames / 3);
    const end = Math.floor((section + 1) * frames / 3);
    const segment = chronological.slice(start, end);
    return segment.length ? 10 * Math.log10(segment.reduce((sum, db) => sum + 10 ** (db / 10), 0) / segment.length) : null;
  });
  levels.sort((a, b) => a - b);
  return {
    centroid: weightedHz / spectralPower, sections,
    shares: powers.map(power => 100 * power / total),
    contrast: levels[Math.floor(.9 * (frames - 1))] - levels[Math.floor(.1 * (frames - 1))]
  };
}

function append(parent, type, value) {
  const node = document.createElement(type);
  node.textContent = value;
  parent.append(node);
  return node;
}

const researchCache = new Map();
let nextLookupAt = 0;

function normalized(value) {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

async function lookupRecording(track) {
  const artist = track.artist.split(',')[0].trim();
  if (!artist) return null;
  const key = normalized(artist) + ' / ' + normalized(track.title);
  if (researchCache.has(key)) return researchCache.get(key);
  const quote = value => '"' + value.replace(/[\\"]/g, '\\$&') + '"';
  const params = new URLSearchParams({
    query: 'recording:' + quote(track.title) + ' AND artist:' + quote(artist), fmt: 'json', limit: '8'
  });
  await new Promise(resolve => setTimeout(resolve, Math.max(0, nextLookupAt - Date.now())));
  nextLookupAt = Date.now() + 1100;
  const response = await fetch('https://musicbrainz.org/ws/2/recording?' + params, {signal: AbortSignal.timeout(10000)});
  if (!response.ok) throw new Error('MusicBrainz lookup failed.');
  const data = await response.json();
  const exact = (data.recordings ?? []).filter(row =>
    normalized(row.title) === normalized(track.title) &&
    row['artist-credit']?.some(credit => [credit.name, credit.artist?.name].some(name => name && normalized(name) === normalized(artist)))
  );
  // Multiple matching performances are common. Never pick a version silently.
  const result = {recording: exact.length === 1 ? exact[0] : null, ambiguous: exact.length > 1, params};
  researchCache.set(key, result);
  return result;
}

function showResearch(out, findings) {
  append(out, 'h3', 'Recording research');
  const list = append(out, 'ol', '');
  for (const {track, result} of findings) {
    const item = append(list, 'li', '');
    const recording = result?.recording;
    if (!recording) {
      append(item, 'span', track.title + ' · ' + (result?.ambiguous ? 'Multiple versions found' : 'No verified recording match'));
      if (result) {
        const link = append(item, 'a', ' Review matches');
        link.href = 'https://musicbrainz.org/search?' + new URLSearchParams({query: result.params.get('query'), type: 'recording', method: 'advanced'});
      }
      continue;
    }
    const link = append(item, 'a', recording.title);
    link.href = 'https://musicbrainz.org/recording/' + recording.id;
    const releaseDate = recording['first-release-date'];
    const duration = recording.length ? Math.round(recording.length / 1000) : null;
    append(item, 'span', (releaseDate ? ' · first listed release ' + releaseDate : '') +
      (duration ? ' · ' + Math.floor(duration / 60) + ':' + String(duration % 60).padStart(2, '0') : ''));
  }
  append(out, 'p', 'MusicBrainz checks recording identity. Interpretation still uses your supplied cues and audio.');
}

function show(name, tracks, audio, skipped, context) {
  const out = $('output');
  out.replaceChildren();
  append(out, 'h3', name);
  const artists = new Map();
  const tags = new Map();
  for (const {artist, tags: trackTags} of tracks) {
    if (artist) {
      const key = artist.toLowerCase();
      const item = artists.get(key) ?? {artist, count: 0};
      item.count++;
      artists.set(key, item);
    }
    trackTags.forEach(tag => tags.set(tag, (tags.get(tag) ?? 0) + 1));
  }
  const ranked = [...tags].sort((a, b) => b[1] - a[1]);
  const stats = append(out, 'div', '');
  stats.className = 'stats';
  for (const [value, label] of [[tracks.length, 'Listed tracks'], [artists.size, 'Listed artists'], [audio.length, 'Audio files']]) {
    const cell = append(stats, 'div', '');
    append(cell, 'strong', value);
    append(cell, 'span', label);
  }
  if (tracks.length) {
    append(out, 'h3', 'Track list patterns');
    const repeat = [...artists.values()].filter(item => item.count > 1).sort((a, b) => b.count - a.count);
    append(out, 'p', repeat.length ? 'Recurring artists: ' + repeat.map(({artist, count}) => artist + ' ×' + count).join(', ') : (artists.size ? 'Each identified artist appears once.' : 'No artist names were supplied.'));
    append(out, 'p', ranked.length ? 'Your mood tags: ' + ranked.map(([tag, count]) => tag + ' ×' + count).join(', ') : 'Add mood tags to describe what you hear in these tracks.');
  }
  if (audio.length) {
    const mean = bands.map((_, i) => audio.reduce((sum, track) => sum + track.shares[i], 0) / audio.length);
    append(out, 'h3', 'Frequency fingerprint');
    append(out, 'p', 'Average share of measured energy per file, with every file weighted equally.');
    bands.forEach(([label, low, high], i) => {
      const row = append(out, 'div', '');
      row.className = 'meter';
      append(row, 'span', label);
      const meter = append(row, 'progress', '');
      meter.max = 100;
      meter.value = mean[i];
      meter.setAttribute('aria-label', label + ', ' + low + ' to ' + high + ' hertz');
      append(row, 'span', mean[i].toFixed(1) + '%');
    });
    append(out, 'h3', 'How the sound moves');
    const list = append(out, 'ol', '');
    const lowEnd = track => track.shares[0] + track.shares[1];
    for (const track of audio) {
      append(list, 'li', track.name + ' · ' + lowEnd(track).toFixed(0) + '% sub bass and bass · ' + track.contrast.toFixed(1) + ' dB level spread · ' +
        Math.round(track.centroid) + ' Hz spectral centroid' +
        (track.sections.every(value => value !== null) ? ' · opening to ending ' +
          (track.sections[2] - track.sections[0]).toFixed(1) + ' dB' : ''));
    }
    if (audio.length > 1) {
      const steps = audio.slice(1).map((track, i) => ({
        from: audio[i].name, to: track.name, delta: lowEnd(track) - lowEnd(audio[i])
      }));
      const biggest = steps.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
      append(out, 'p', Math.abs(biggest.delta) < 1 ? 'Low-end share changes by less than one percentage point between consecutive files.' :
        'Biggest low-end shift: ' + biggest.from + ' to ' + biggest.to + ' (' + (biggest.delta > 0 ? '+' : '') + biggest.delta.toFixed(0) + ' percentage points).');
    }
    append(out, 'h3', 'What someone might reach for this for');
    const low = mean[0] + mean[1];
    const high = mean[4] + mean[5];
    const interpretation = low > 55
      ? 'The strong low end could make this a soundtrack for getting absorbed in a physical, enveloping sound.'
      : high > 30
        ? 'The prominent upper frequencies could suit someone looking for a crisp, attention-grabbing sound.'
        : 'The spread across frequency bands leaves room for different uses. Notice whether you reach for these tracks to focus, unwind, or change your energy.';
    append(out, 'p', interpretation + ' These are prompts about listening intent. How the listener actually felt requires their own account.');
    append(out, 'p', 'Method: Up to 96 evenly spaced windows per file. Level spread compares the 90th and 10th percentile window levels. Spectral centroid is the energy-weighted mean frequency. Opening-to-ending level compares the energy averages of the first and last thirds.');
  } else if (ranked.length) {
    append(out, 'h3', 'What someone might reach for this for');
    append(out, 'p', 'The recurring “' + ranked[0][0] + '” tag suggests a mood the curator might want to enter, stay with, or play against. Which feels closest?');
  }
  if (skipped.length) append(out, 'p', 'Could not analyze: ' + skipped.join(', ') + '.');
  currentEra = undefined;
  $('save-era').disabled = true;
  profile(out, name, tracks, audio, ranked, context);
  $('copy').hidden = false;
}

$('demo').addEventListener('click', () => {
  $('mode').value = 'era';
  syncMode();
  $('period').value = 'Example era';
  $('name').value = 'Dreaming after midnight';
  $('tracks').value = demo;
  $('audio').value = '';
  $('form').requestSubmit();
});

$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('output').innerText);
    $('status').textContent = 'Report copied.';
  } catch {
    $('status').textContent = 'Clipboard unavailable. Select and copy the report text.';
  }
});

$('form').addEventListener('submit', async event => {
  event.preventDefault();
  const buttons = [...$('form').querySelectorAll('button')];
  $('error').textContent = '';
  $('status').textContent = '';
  let context;
  try {
    const tracks = parseTracks($('tracks').value);
    const files = [...$('audio').files];
    const name = $('name').value.trim() || 'Untitled playlist';
    if (!tracks.length && !files.length) throw new Error('Add a track list or choose audio files.');
    const profileContext = {
      mode: $('mode').value, period: $('period').value.trim(), kind: $('kind').value
    };
    const audio = [];
    const skipped = [];
    buttons.forEach(button => { button.disabled = true; });
    if (files.length) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) throw new Error('Your browser does not support audio analysis.');
      context = new AudioContext();
      for (const [i, file] of files.entries()) {
        $('status').textContent = 'Analyzing audio ' + (i + 1) + ' of ' + files.length + '…';
        try {
          const buffer = await context.decodeAudioData(await file.arrayBuffer());
          audio.push({name: file.name, ...measure(buffer)});
        } catch {
          skipped.push(file.name);
        }
      }
    }
    if (!tracks.length && !audio.length) throw new Error('No usable audio could be decoded. Try a WAV or MP3 file.');
    show(name, tracks, audio, skipped, profileContext);
    if ($('research').checked && tracks.length) {
      const findings = [];
      let unavailable = false;
      for (const [i, track] of tracks.entries()) {
        $('status').textContent = 'Checking recording ' + (i + 1) + ' of ' + tracks.length + '…';
        try {
          findings.push({track, result: await lookupRecording(track)});
        } catch {
          unavailable = true;
          break;
        }
      }
      if (findings.length) showResearch($('output'), findings);
      if (unavailable) append($('output'), 'p', 'MusicBrainz was unavailable for the remaining tracks.');
    }
    $('status').textContent = 'Report ready.';
    $('report').focus();
  } catch (error) {
    $('status').textContent = '';
    $('error').textContent = error.message;
  } finally {
    buttons.forEach(button => { button.disabled = false; });
    if (context) await context.close().catch(() => {});
  }
});

const prompts = {
  reflective: 'You may have been using these songs to sit with something you were still making sense of.',
  dreamy: 'These songs may have given you room to imagine how things could feel.',
  driving: 'You may have reached for these songs when you wanted momentum.',
  dark: 'These songs may have offered somewhere to put complicated feelings.'
};
let currentEra;
const storageKey = 'liner-notes-eras-v2';
let eras = [];
try {
  eras = JSON.parse(localStorage.getItem(storageKey) || '[]');
  if (!Array.isArray(eras)) eras = [];
} catch {}

function syncMode() {
  const mode = $('mode').value;
  $('era').hidden = mode !== 'era';
  $('relationship').hidden = mode !== 'relationship';
}
$('mode').addEventListener('change', syncMode);
syncMode();

function profile(out, name, tracks, audio, ranked, context) {
  const {mode, period, kind} = context;
  if (mode === 'playlist') return;
  const lead = ranked[0]?.[0];
  const interpretation = Object.hasOwn(prompts, lead) ? prompts[lead] :
    lead ? 'Consider what the recurring “' + lead + '” mood let you express at the time.' :
    'Which lyric or moment best captures what you wanted the playlist to hold?';
  append(out, 'h3', mode === 'era' ? 'Life era portrait' : kind + ' portrait');
  if (period && mode === 'era') append(out, 'p', period);
  if (mode === 'era' && lead) append(out, 'p', interpretation);
  readPlaylist(out, tracks, audio, ranked, mode);
  if (mode === 'era') {
    const tagged = tracks.filter(track => track.tags.length);
    const first = tagged[0]?.tags.join(', ');
    const last = tagged.at(-1)?.tags.join(', ');
    if (tagged.length > 1 && first !== last) append(out, 'p', 'The mood shifts from ' + first + ' at the opening to ' + last + ' at the close of the tagged tracks.');
    currentEra = {
      name, period, tracks: tracks.length, moods: ranked.slice(0, 3).map(([tag]) => tag),
      bass: audio.length ? audio.reduce((sum, row) => sum + row.shares[0] + row.shares[1], 0) / audio.length : null
    };
    $('save-era').disabled = false;
    return;
  }
}

const motifs = [
  ['longing', /\b(miss you|need you|want you|wish you|come back|waiting|longing|yearning)\b/i,
    'The playlist reads like reaching for someone and lingering in the distance between you.'],
  ['closeness', /\b(hold me|stay with me|by your side|together|home|safe|tender)\b/i,
    'The playlist emphasizes closeness and the feeling of having somewhere to land.'],
  ['distance', /\b(goodbye|leave|away|alone|strangers?|separate|over you)\b/i,
    'Distance keeps appearing. The playlist may be giving shape to separation or making room to let go.'],
  ['friction', /\b(hurt|fight|cruel|lie|lies|toxic|break|obsession|jealous)\b/i,
    'The playlist gives tension an audible place in the story. It could be expressing conflict or exploring intensity through music.']
];

function readPlaylist(out, tracks, audio, ranked, mode) {
  const themes = motifs.map(([name, pattern, reading]) => ({
    name, reading, evidence: tracks.filter(track => pattern.test([track.title, ...track.tags].join(' ')))
  })).filter(theme => theme.evidence.length)
    .sort((a, b) => b.evidence.length - a.evidence.length);
  const theme = themes[0];
  const second = themes[1];
  if (theme) {
    append(out, 'p', theme.reading);
    for (const {name, evidence} of themes.slice(0, 2)) {
      append(out, 'p', 'Cues for ' + name + ' in titles or supplied tags: ' +
        evidence.slice(0, 3).map(track => '“' + track.title + '”').join(', ') + '.');
    }
    if (second) append(out, 'p', 'There are two currents here: ' + theme.name + ' and ' + second.name + '. The mix may be holding both at once.');
  } else if (ranked.length && mode === 'relationship') {
    append(out, 'p', 'The portrait leans “' + ranked[0][0] + '.” That is the mood you return to most in the tags, and it may capture how you wanted this person or connection to feel in the playlist.');
  } else if (!ranked.length && !audio.length) {
    append(out, 'p', 'These titles offer few clear emotional cues. Add audio or your own notes about the songs for a deeper interpretation.');
  }
  if (audio.length > 1) {
    const bass = row => row.shares[0] + row.shares[1];
    const shift = bass(audio.at(-1)) - bass(audio[0]);
    if (Math.abs(shift) >= 8) {
      append(out, 'p', 'The ending has ' + Math.abs(shift).toFixed(0) + ' percentage points ' +
        (shift > 0 ? 'more' : 'less') + ' low-end energy than the opening. The sound ' +
        (shift > 0 ? 'gains weight.' : 'lightens in the bass.'));
    }
  }
  if (mode === 'relationship') {
    relationshipScene(out, tracks, audio, themes, ranked);
  }
}


const scenes = {
  longing: ['Waiting for the reply', 'Picture a conversation that ended before either person said what they meant. The scene keeps returning to the empty space after the last message. There is pleasure in imagining what might happen next, and an ache in having to imagine it at all.'],
  closeness: ['A place to land', 'Picture the moment a visit stops feeling like a visit. The conversation wanders, there is no hurry to fill a silence, and staying a little longer feels natural. The tenderness in this reading comes from ordinary time together.'],
  distance: ['The long way home', 'Picture leaving somewhere familiar and realizing halfway home that you are already replaying it. The emotional movement here is between wanting to keep the memory intact and learning what it feels like to walk away from it.'],
  friction: ['A conversation with an edge', 'Picture two people in a room after the tone of the conversation has changed. Even a small gesture feels charged. In this reading the pull comes partly from the uncertainty about what will happen when someone finally speaks.']
};

function relationshipScene(out, tracks, audio, themes, ranked) {
  const first = tracks[0];
  const last = tracks.at(-1);
  const dominant = themes[0];
  const strongest = dominant && scenes[dominant.name];
  append(out, 'h3', 'The connection as a scene');
  if (strongest) {
    const [caption, scene] = strongest;
    append(out, 'h4', caption);
    append(out, 'p', scene);
    const counter = themes[1];
    if (counter) {
      const firstCue = dominant.evidence[0];
      const counterCue = counter.evidence[0];
      append(out, 'h4', 'Where the feeling gets complicated');
      append(out, 'p', '“' + firstCue.title + '” brings ' + dominant.name + ' into the portrait. “' +
        counterCue.title + '” also introduces ' + counter.name +
        '. Together those cues leave room for a connection that felt different depending on the moment you were remembering.');
    }
  } else if (ranked.length) {
    append(out, 'p', 'The scene has a “' + ranked[0][0] + '” atmosphere across ' +
      ranked[0][1] + ' tracks. ' + (ranked[1] ? 'The “' + ranked[1][0] +
      '” tracks give that feeling a second texture.' : 'That repeated mood gives the portrait a steady tone.'));
  } else if (audio.length) {
    append(out, 'p', 'The audio gives this scene a physical shape. Its weight, brightness, and changes in level are the strongest clues here.');
  }
  if (first && last && first !== last) {
    append(out, 'h4', 'Opening and closing shots');
    const cue = track => themes.find(item => item.evidence.includes(track))?.name || track.tags[0];
    const opening = cue(first);
    const closing = cue(last);
    append(out, 'p', '“' + first.title + '” sets the opening' + (opening ? ' with ' + opening : '') +
      '. “' + last.title + '” gets the last word' + (closing ? ' with ' + closing : '') + '.' +
      (opening && closing && opening !== closing ? ' Read in order, that puts the emotional movement between ' +
      opening + ' and ' + closing + '.' : opening && closing ? ' That feeling frames both ends of the portrait.' : ''));
  }
  if (audio.length) {
    append(out, 'h4', 'What the sound does to the scene');
    const moving = audio.reduce((best, row) => row.contrast > best.contrast ? row : best);
    append(out, 'p', '“' + moving.name + '” has ' + (audio.length > 1 ? 'the widest level spread in the supplied audio, at ' : 'a level spread of ') +
      moving.contrast.toFixed(1) + ' dB across sampled moments. ' +
      (moving.contrast >= 8 ? 'Imagine the scene receding into quiet and then coming forward again.' :
        'The sampled level stays comparatively even, which can give the scene a steadier presence.'));
  }
  append(out, 'p', 'This is an imagined portrait of how the playlist frames the connection. Its health depends on how you treat each other over time.');
}

function renderEras() {
  const target = $('eras');
  target.replaceChildren();
  eras.forEach((era, i) => {
    const card = append(target, 'div', '');
    card.className = 'era-card';
    append(card, 'strong', era.period ? era.name + ' · ' + era.period : era.name);
    append(card, 'p', era.tracks + ' listed tracks' + (era.moods.length ? ' · ' + era.moods.join(', ') : '') +
      (era.bass === null ? '' : ' · ' + era.bass.toFixed(1) + '% low-end energy'));
    const previous = eras[i - 1];
    if (previous) {
      const shared = era.moods.filter(tag => previous.moods.includes(tag));
      const fresh = era.moods.filter(tag => !previous.moods.includes(tag));
      if (shared.length) append(card, 'p', 'Carried over from ' + previous.name + ': ' + shared.join(', ') + '.');
      if (fresh.length && previous.moods.length) append(card, 'p', 'New among the top moods: ' + fresh.join(', ') + '.');
      if (era.bass !== null && previous.bass !== null) {
        const delta = era.bass - previous.bass;
        append(card, 'p', 'Low-end energy changed by ' + (delta > 0 ? '+' : '') + delta.toFixed(1) + ' percentage points.');
      }
    }
    const remove = append(card, 'button', 'Remove era');
    remove.className = 'secondary';
    remove.addEventListener('click', () => persistEras(eras.filter((_, index) => index !== i)));
  });
}

function persistEras(next) {
  eras = next;
  try {
    localStorage.setItem(storageKey, JSON.stringify(eras));
    $('era-status').textContent = 'Era comparison updated.';
  } catch {
    $('era-status').textContent = 'Updated for this session. Browser storage is unavailable.';
  }
  renderEras();
}
$('save-era').addEventListener('click', () => {
  if (!currentEra) return;
  persistEras([...eras, currentEra]);
  $('save-era').disabled = true;
});
renderEras();

function screenshotTracks(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => {
    return /[\p{L}\p{N}]/u.test(line) &&
      !/^(spotify|title|album|date added|now playing|playlist|search|your library|home|download|shuffle|play)$/i.test(line) &&
      !/^\d{1,3}:\d{2}$/.test(line);
  }).map(line => line.replace(/^\d{1,3}\s+(?=[\p{L}])/u, '').replace(/^[♫♪•]+\s*/, ''));
  const tracks = [];
  for (let i = 0; i < lines.length; i++) {
    const columns = lines[i].split(/\t+| {3,}/).filter(Boolean);
    if (columns.length >= 2) {
      tracks.push([cleanTrackText(columns[1]), cleanTrackText(columns[0])].filter(Boolean).join(' — '));
      continue;
    }
    const title = cleanTrackText(lines[i]);
    if (/—/.test(title)) {
      tracks.push(title);
      continue;
    }
    if (i + 1 < lines.length) {
      const artist = cleanTrackText(lines[++i]).replace(/^\[?E\]?\s+(?=\S)/, '');
      tracks.push([artist, title].filter(Boolean).join(' — '));
    } else if (title) {
      tracks.push(title);
    }
  }
  return tracks;
}

function loadOCR() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.min.js';
    script.onload = () => window.Tesseract ? resolve(window.Tesseract) : reject(new Error('OCR unavailable.'));
    script.onerror = () => { script.remove(); reject(new Error('OCR unavailable.')); };
    document.head.append(script);
  });
}

$('import-screenshots').addEventListener('click', async () => {
  const files = [...$('screenshots').files];
  const status = $('import-status');
  if (!files.length) {
    status.textContent = 'Choose one or more screenshots first.';
    return;
  }
  $('import-screenshots').disabled = true;
  status.textContent = 'Loading text recognition…';
  let worker;
  const imported = [];
  let skipped = 0;
  try {
    const ocr = await loadOCR();
    worker = await ocr.createWorker('eng');
    await worker.setParameters({tessedit_pageseg_mode: ocr.PSM.SINGLE_BLOCK});
    for (const [i, file] of files.entries()) {
      status.textContent = 'Reading screenshot ' + (i + 1) + ' of ' + files.length + '…';
      try {
        const {data} = await worker.recognize(file);
        const rows = screenshotTracks(data.text);
        if (rows.length) imported.push(...rows);
        else skipped++;
      } catch {
        skipped++;
      }
    }
    const existing = $('tracks').value.trim();
    const key = line => line.split('|')[0].trim().toLowerCase();
    const seen = new Set(existing ? existing.split(/\r?\n/).map(key) : []);
    const added = imported.filter(line => {
      if (seen.has(key(line))) return false;
      seen.add(key(line));
      return true;
    });
    if (added.length) $('tracks').value = [existing, ...added].filter(Boolean).join('\n');
    status.textContent = imported.length
      ? added.length + ' track rows added. Check titles and artists before you analyze.' +
        (skipped ? ' Could not read ' + skipped + ' screenshot(s).' : '')
      : 'No track rows found. Try a clearer crop with titles and artists visible.';
    if (added.length) $('tracks').focus();
  } catch {
    status.textContent = 'Text recognition could not load. Check your connection and try again.';
  } finally {
    if (worker) await worker.terminate().catch(() => {});
    $('import-screenshots').disabled = false;
  }
});
