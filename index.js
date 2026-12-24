const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const {
  Client, Options, GatewayIntentBits, SlashCommandBuilder, MessageFlags,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, SectionBuilder,
  TextDisplayBuilder, ThumbnailBuilder, SeparatorBuilder, PermissionFlagsBits, StringSelectMenuBuilder,
} = require('discord.js');
const { Player, QueryType, QueueRepeatMode } = require('discord-player');
const { SoundCloudExtractor, AttachmentExtractor } = require('@discord-player/extractor');
const youtubedl = require('youtube-dl-exec');

const TMP = path.join(os.tmpdir(), 'musicbot');
const MAX_UPLOAD = 10 * 1024 * 1024;
const NOT_FOUND = 'ما لقيت الأغنية، جرب رابط تيك توك أو X';

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

/* ---------- الروابط والتحميل ---------- */
function hostOf(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.hostname : null;
  } catch {
    return null;
  }
}
const isDomain = (host, list) => list.some((d) => host === d || host.endsWith(`.${d}`));

// تحميل واحد في كل مرة لكل البوتات، لأن yt-dlp و ffmpeg أكثر شي يستهلك
let lastDownload = Promise.resolve();
function download(url, video = false) {
  const job = lastDownload.then(() => runDownload(url, video));
  lastDownload = job.catch(() => {});
  return job;
}

async function runDownload(url, video) {
  const id = randomUUID();
  const flags = {
    output: path.join(TMP, `${id}.%(ext)s`),
    noPlaylist: true,
    maxFilesize: '50M',
    dumpSingleJson: true,
    noSimulate: true,
  };
  if (video) flags.format = 'best[ext=mp4][filesize<10M]/best[ext=mp4]/best';
  else Object.assign(flags, { extractAudio: true, audioFormat: 'mp3' });

  const cleanup = () => {
    for (const f of fs.readdirSync(TMP)) {
      if (f.startsWith(id)) fs.rmSync(path.join(TMP, f), { force: true });
    }
  };
  try {
    const info = await youtubedl(url, flags, { timeout: 90_000 });
    const name = fs.readdirSync(TMP).find((f) => f.startsWith(id) && !f.endsWith('.part'));
    if (!name) throw new Error('no file');
    return {
      file: path.join(TMP, name),
      title: String(info.title || 'مقطع').slice(0, 250),
      duration: Number(info.duration) || 0,
      thumbnail: info.thumbnail,
      url,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

// يرجع المقطع المحمل، أو null إذا ما لقى شي
async function fetchSong(query, video) {
  const host = hostOf(query);
  if (host) {
    if (!isDomain(host, ['tiktok.com', 'x.com', 'twitter.com', 'soundcloud.com'])) return null;
    return download(query, video);
  }
  const result = await player.search(query, { searchEngine: QueryType.SOUNDCLOUD_SEARCH });
  // نجرب أول ٣ نتائج لأن بعضها محمي وما يتحمل
  for (const track of result.tracks.slice(0, 3)) {
    try {
      return await download(track.url, video);
    } catch (err) {
      console.error('فشل تحميل', track.url, err.message);
    }
  }
  return null;
}

/* ---------- زر MP3 ---------- */
const mp3Links = new Map();

function mp3Id(url) {
  const id = randomUUID();
  mp3Links.set(id, url);
  if (mp3Links.size > 500) mp3Links.delete(mp3Links.keys().next().value);
  return `mp3:${id}`;
}

async function sendMp3(i) {
  const url = mp3Links.get(i.customId.slice(4));
  if (!url) return i.reply({ content: 'انتهى الزر', flags: MessageFlags.Ephemeral });
  await i.deferReply();
  let song;
  try {
    song = await download(url);
    if (fs.statSync(song.file).size > MAX_UPLOAD) return await i.editReply('الملف أكبر من 10MB');
    await i.editReply({ files: [{ attachment: song.file, name: 'audio.mp3' }] });
  } catch (err) {
    console.error(err);
    await i.editReply('ما قدرت أحمل المقطع').catch(() => {});
  } finally {
    if (song) fs.rmSync(song.file, { force: true });
  }
}

/* ---------- الأوامر ---------- */
const DEFAULT_PREFIX = process.env.PREFIX || '!';
const prefixes = new Map(); // تنمسح إذا أعيد تشغيل البوت

const commands = [
  new SlashCommandBuilder().setName('play').setDescription('شغل أغنية أو رابط')
    .addStringOption((o) => o.setName('query').setDescription('اسم الأغنية أو رابط تيك توك / X / ساوند')
      .setRequired(true).setAutocomplete(true))
    .addStringOption((o) => o.setName('send').setDescription('أرسلها كملف بدل التشغيل')
      .addChoices({ name: 'فيديو', value: 'video' }, { name: 'صوت', value: 'audio' })),
  new SlashCommandBuilder().setName('prefix').setDescription('غير البريفكس')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((o) => o.setName('new').setDescription('البريفكس الجديد')
      .setRequired(true).setMaxLength(5)),
  new SlashCommandBuilder().setName('panel').setDescription('لوحة سحب البوتات'),
].map((c) => c.setDMPermission(false).toJSON());

// بوتات كثيرة في عملية وحدة: DISCORD_TOKEN و DISCORD_TOKEN_2 وهكذا
const registry = new Map(); // آيدي البوت -> معلوماته

function startBot({ n, token, botId, home: HOME }) {
  const client = new Client({
    // ما نحفظ في الذاكرة شي ما نحتاجه
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 0,
      ReactionManager: 0,
      PresenceManager: 0,
      GuildEmojiManager: 0,
      GuildStickerManager: 0,
      GuildScheduledEventManager: 0,
    }),
    intents: [
      GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent,
    ],
  });
  const player = new Player(client);

  /* ---------- الملفات المؤقتة ---------- */
  const guildFiles = new Map();

  function keepFile(guildId, file) {
    if (!guildFiles.has(guildId)) guildFiles.set(guildId, new Set());
    guildFiles.get(guildId).add(file);
  }
  function removeFile(guildId, file) {
    if (!file) return;
    fs.rm(file, { force: true }, () => {});
    guildFiles.get(guildId)?.delete(file);
  }

  const panels = new Map();
  const pending = new Map(); // طلبات قيد التحميل لكل سيرفر

  /* ---------- لوحة التشغيل ---------- */

  const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  function progress(queue, total) {
    const now = Math.max(0, (queue.node.estimatedPlaybackTime || 0) / 1000);
    if (!total) return clock(now);
    const done = Math.min(now, total);
    const pos = Math.min(14, Math.floor((done / total) * 15));
    const bar = '▬'.repeat(pos) + '🔘' + '▬'.repeat(14 - pos);
    return `\u200E${bar}\n${clock(done)} / ${clock(total)} • الباقي ${clock(total - done)}`;
  }

  const button = (id, label) =>
    new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(ButtonStyle.Secondary);
  const row = (...items) => new ActionRowBuilder().addComponents(...items);
  const text = (content) => new TextDisplayBuilder().setContent(content);

  // لوحة Components V2
  function panelView(queue, track, mp3, closed = false) {
    const meta = track.metadata ?? {};
    const title = `### ${meta.title ?? track.title}`;
    const box = new ContainerBuilder();

    if (meta.thumbnail?.startsWith('http')) {
      box.addSectionComponents(new SectionBuilder()
        .addTextDisplayComponents(text(title))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(meta.thumbnail)));
    } else {
      box.addTextDisplayComponents(text(title));
    }
    if (closed) return box.addTextDisplayComponents(text('انتهى التشغيل'));

    const status = queue.node.isPaused() ? '⏸️ موقف' : '▶️ شغال';
    const repeat = queue.repeatMode === QueueRepeatMode.TRACK ? 'مفعل' : 'مطفي';
    box.addTextDisplayComponents(
      text(progress(queue, meta.duration)),
      text(`${status} • الصوت ${queue.node.volume}% • التكرار ${repeat} • بالانتظار ${queue.tracks.size}`),
    );
    box.addSeparatorComponents(new SeparatorBuilder());
    box.addActionRowComponents(
      row(button('p:play', '▶️ تشغيل'), button('p:pause', '⏸️ وقف مؤقت'), button('p:stop', '⏹️ إيقاف')),
      row(button('p:back', '⏪ ترجيع'), button('p:forward', '⏩ تقديم'), button('p:repeat', '🔁 تكرار')),
      row(button('p:down', '🔉 قصر الصوت'), button('p:up', '🔊 طول الصوت'), button('p:next', '⏭️ تغيير')),
    );
    if (mp3) box.addActionRowComponents(row(button(mp3, '⬇️ أرسل MP3')));
    return box;
  }

  function closePanel(guildId) {
    const panel = panels.get(guildId);
    if (!panel) return;
    clearInterval(panel.timer);
    panels.delete(guildId);
    panel.message.edit({ components: [panelView(null, panel.track, null, true)] }).catch(() => {});
  }

  player.events.on('playerStart', async (queue, track) => {
    const id = queue.guild.id;
    // إعادة نفس المقطع (تكرار أو تقديم) ما تحتاج لوحة جديدة
    if (panels.get(id)?.trackId === track.id) return;
    closePanel(id);
    try {
      const meta = track.metadata ?? {};
      const mp3 = meta.url && mp3Id(meta.url);
      const message = await queue.metadata.channel.send({
        components: [panelView(queue, track, mp3)],
        flags: MessageFlags.IsComponentsV2,
      });
      let busy = false;
      const timer = setInterval(async () => {
        if (busy || !queue.currentTrack || queue.node.isPaused()) return;
        busy = true;
        await message.edit({ components: [panelView(queue, queue.currentTrack, mp3)] }).catch(() => {});
        busy = false;
      }, 10_000);
      closePanel(id);
      panels.set(id, { message, timer, track, mp3, trackId: track.id });
    } catch (err) {
      console.error(err);
    }
  });

  player.events.on('playerFinish', (queue, track) => {
    if (queue.repeatMode === QueueRepeatMode.TRACK) return;
    closePanel(queue.guild.id);
    removeFile(queue.guild.id, track.metadata?.file);
  });
  player.events.on('playerSkip', (queue, track) => removeFile(queue.guild.id, track.metadata?.file));
  player.events.on('queueDelete', (queue) => {
    closePanel(queue.guild.id);
    for (const file of guildFiles.get(queue.guild.id) ?? []) removeFile(queue.guild.id, file);
  });
  player.events.on('error', (queue, err) => console.error(err));
  player.events.on('playerError', (queue, err) => console.error(err));

  async function control(i) {
    const queue = player.nodes.get(i.guildId);
    const fail = (content) => i.reply({ content, flags: MessageFlags.Ephemeral });
    if (!queue?.currentTrack) return fail('ما فيه شي شغال');
    if (i.member.voice.channelId !== queue.channel?.id) return fail('ادخل نفس الروم أول');

    await i.deferUpdate();
    const action = i.customId.slice(2);
    const now = queue.node.estimatedPlaybackTime || 0;
    const total = (queue.currentTrack.metadata?.duration || 0) * 1000;

    if (action === 'play') queue.node.setPaused(false);
    if (action === 'pause') queue.node.setPaused(true);
    if (action === 'stop') return queue.delete();
    if (action === 'next') return queue.node.skip();
    if (action === 'back') await queue.node.seek(Math.max(0, now - 10_000));
    if (action === 'forward') {
      if (total && now + 10_000 >= total) return queue.node.skip();
      await queue.node.seek(now + 10_000);
    }
    if (action === 'up') queue.node.setVolume(Math.min(150, queue.node.volume + 10));
    if (action === 'down') queue.node.setVolume(Math.max(0, queue.node.volume - 10));
    if (action === 'repeat') {
      queue.setRepeatMode(queue.repeatMode === QueueRepeatMode.TRACK ? QueueRepeatMode.OFF : QueueRepeatMode.TRACK);
    }
    const panel = panels.get(i.guildId);
    if (queue.currentTrack && panel) {
      await i.editReply({ components: [panelView(queue, queue.currentTrack, panel.mp3)] });
    }
  }

  async function suggest(i) {
    const q = i.options.getFocused().trim();
    if (q.length < 2 || q.startsWith('http')) return i.respond([]);
    const result = await player.search(q, { searchEngine: QueryType.SOUNDCLOUD_SEARCH });
    return i.respond(result.tracks
      .filter((t) => t.url.length <= 100)
      .slice(0, 10)
      .map((t) => ({ name: `${t.duration} | ${t.title}`.slice(0, 100), value: t.url })));
  }

  // respond: دالة ترد على أمر السلاش أو رسالة البريفكس
  async function handlePlay(request) {
    const { guild, member, textChannel, query, send, respond } = request;
    const channel = member.voice.channel;
    const botChannel = guild.members.me.voice.channelId;
    const playing = player.nodes.get(guild.id)?.currentTrack;

    if (!send && !channel) return respond('ادخل روم صوتي أول');
    if (!send && playing && botChannel !== channel.id) return respond('أنا مشغول في روم ثاني');
    if (!send && request.viaPrefix && HOME && botChannel && botChannel !== HOME && botChannel !== channel.id) {
      return respond('كل البوتات محجوزة، اسحب واحد من اللوحة');
    }

    let song;
    try {
      song = await fetchSong(query, send === 'video');
    } catch (err) {
      console.error(err);
    }
    if (!song) return respond(NOT_FOUND);

    if (send) {
      try {
        if (fs.statSync(song.file).size > MAX_UPLOAD) return await respond('الملف أكبر من 10MB');
        return await respond({ files: [song.file] });
      } finally {
        fs.rmSync(song.file, { force: true });
      }
    }

    // لو كان فاضي في رومه، ينتقل لروم الطالب (قبل حفظ الملف لأن الحذف يمسح الملفات)
    const idle = player.nodes.get(guild.id);
    if (idle && !idle.currentTrack) {
      if (guild.members.me.voice.channelId === channel.id) idle.setMetadata({ channel: textChannel });
      else idle.delete();
    }

    setStay(guild.id, channel.id);
    keepFile(guild.id, song.file);
    try {
      const result = await player.search(song.file, { searchEngine: QueryType.FILE });
      if (!result.hasTracks()) throw new Error('unreadable file');
      result.tracks[0].setMetadata(song);
      await player.play(channel, result, {
        connectionOptions: { group: client.user.id },
        nodeOptions: {
          metadata: { channel: textChannel },
          ...nodeDefaults,
        },
      });
      await respond(`🎵 أضفت: ${song.title}`);
    } catch (err) {
      removeFile(guild.id, song.file);
      throw err;
    }
  }

  async function play(request) {
    const id = request.guild.id;
    pending.set(id, (pending.get(id) ?? 0) + 1);
    try {
      return await handlePlay(request);
    } finally {
      pending.set(id, pending.get(id) - 1);
    }
  }

  async function slash(i) {
    if (i.commandName === 'prefix') {
      const value = i.options.getString('new').trim();
      if (!value || value.startsWith('/')) return i.reply({ content: 'بريفكس غير صالح', flags: MessageFlags.Ephemeral });
      prefixes.set(i.guildId, value);
      return i.reply(`البريفكس صار \`${value}\``);
    }
    if (i.commandName === 'panel') {
      return i.reply({ components: [pullPanel(i.guild)], flags: MessageFlags.IsComponentsV2 });
    }
    if (i.commandName !== 'play') return;
    await i.deferReply();
    return play({
      guild: i.guild,
      member: i.member,
      textChannel: i.channel,
      query: i.options.getString('query').trim(),
      send: i.options.getString('send'),
      respond: (m) => i.editReply(m),
    });
  }

  client.on('messageCreate', async (msg) => {
    if (msg.author.bot || !msg.inGuild()) return;
    const prefix = prefixes.get(msg.guildId) ?? DEFAULT_PREFIX;
    if (!msg.content.startsWith(prefix) || !msg.member) return;
    const [name = '', ...args] = msg.content.slice(prefix.length).trim().split(/\s+/);
    const cmd = name.toLowerCase();
    const query = args.join(' ');
    const known = ['play', 'p', 'شغل', 'skip', 'تخطي', 'stop', 'ايقاف', 'pause', 'وقف', 'resume', 'كمل', 'panel', 'لوحة'];
    if (!known.includes(cmd) || !shouldHandle(msg, ['play', 'p', 'شغل'].includes(cmd), ['panel', 'لوحة'].includes(cmd))) return;

    try {
      if (['panel', 'لوحة'].includes(cmd)) {
        return await msg.reply({ components: [pullPanel(msg.guild)], flags: MessageFlags.IsComponentsV2 });
      }
      if (['play', 'p', 'شغل'].includes(cmd)) {
        if (!query) return await msg.reply(`اكتب: ${prefix}شغل اسم الأغنية`);
        const wait = await msg.reply('⏳ أدور عليها...');
        return await play({
          guild: msg.guild,
          member: msg.member,
          textChannel: msg.channel,
          query,
          viaPrefix: true,
          respond: (m) => wait.edit(m),
        });
      }

      const actions = {
        skip: 'next', 'تخطي': 'next', stop: 'stop', 'ايقاف': 'stop',
        pause: 'pause', 'وقف': 'pause', resume: 'play', 'كمل': 'play',
      };
      if (!Object.hasOwn(actions, cmd)) return;
      const queue = player.nodes.get(msg.guildId);
      if (!queue?.currentTrack) return await msg.reply('ما فيه شي شغال');
      if (msg.member.voice.channelId !== queue.channel?.id) return await msg.reply('ادخل نفس الروم أول');
      if (actions[cmd] === 'next') queue.node.skip();
      if (actions[cmd] === 'stop') queue.delete();
      if (actions[cmd] === 'pause') queue.node.setPaused(true);
      if (actions[cmd] === 'play') queue.node.setPaused(false);
      await msg.react('✅');
    } catch (err) {
      console.error(err);
      await msg.reply('صار خطأ، جرب مرة ثانية').catch(() => {});
    }
  });

  client.once('clientReady', async () => {
    await player.extractors.register(SoundCloudExtractor, {});
    await player.extractors.register(AttachmentExtractor, {});
    await client.application.commands.set(commands);
    console.log(player.scanDeps());
    console.log(`شغال باسم ${client.user.tag}`);
  });

  client.on('interactionCreate', async (i) => {
    if (!i.inGuild()) return;
    try {
      if (i.isAutocomplete()) await suggest(i);
      else if ((i.isStringSelectMenu() || i.isButton()) && i.customId.startsWith('pull')) await pull(i);
      else if (i.isButton() && i.customId.startsWith('mp3:')) await sendMp3(i);
      else if (i.isButton() && i.customId.startsWith('p:')) await control(i);
      else if (i.isChatInputCommand()) await slash(i);
    } catch (err) {
      console.error(err);
      if (i.isAutocomplete()) return;
      const msg = { content: 'صار خطأ، جرب مرة ثانية', flags: MessageFlags.Ephemeral };
      await (i.deferred || i.replied ? i.followUp(msg) : i.reply(msg)).catch(() => {});
    }
  });

  /* ---------- الروم الثابت وتوزيع البوتات ---------- */
  const nodeDefaults = { leaveOnEnd: false, leaveOnEmpty: false, leaveOnStop: false };

  // آخر روم لكل سيرفر، محفوظ في ملف
  const STATE = path.join(process.env.DATA_DIR || __dirname, `state-${n}.json`);
  let stay = {};
  try {
    stay = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch {
    // أول تشغيل
  }
  function setStay(guildId, channelId) {
    if (channelId) stay[guildId] = channelId;
    else delete stay[guildId];
    try {
      fs.writeFileSync(STATE, JSON.stringify(stay));
    } catch (err) {
      console.error('ما قدرت أحفظ الروم:', err.message);
    }
  }

  const isBusy = (guildId) => Boolean(pending.get(guildId) || player.nodes.get(guildId)?.currentTrack);

  // مين من البوتات يرد على أمر البريفكس
  function shouldHandle(msg, isPlay, isPanel) {
    const present = [...registry.values()].filter((b) => msg.guild.members.cache.has(b.client.user?.id));
    const voice = msg.member.voice.channelId;
    const roomOf = (b) => msg.guild.voiceStates.cache.get(b.client.user.id)?.channelId;
    const mine = voice ? present.filter((b) => roomOf(b) === voice) : [];
    // البوت اللي معك في الروم هو اللي يرد، والأولوية للي يشغل
    if (mine.length) return (mine.find((b) => b.isBusy(msg.guildId)) ?? mine[0]).client === client;
    if (isPanel) return present[0]?.client === client;
    if (!isPlay) return false;
    // ما معك أحد: يجيك بوت فاضي من الروم الرئيسي
    const free = present.find((b) => {
      const at = roomOf(b);
      return !b.isBusy(msg.guildId) && (!b.home || !at || at === b.home);
    });
    return (free ?? present[0])?.client === client;
  }

  let checking = false;
  async function stayHome() {
    if (checking) return;
    checking = true;
    try {
      // الروم الرئيسي، وفوقه آخر روم انسحب له البوت
      const targets = new Map();
      if (HOME) {
        const home = await client.channels.fetch(HOME).catch(() => null);
        if (home) targets.set(home.guild.id, home.id);
        else console.error('الروم الرئيسي غير صحيح');
      }
      for (const [guildId, channelId] of Object.entries(stay)) targets.set(guildId, channelId);

      for (const [guildId, channelId] of targets) {
        try {
          if (isBusy(guildId)) continue;
          const channel = await client.channels.fetch(channelId);
          let queue = player.nodes.get(guildId);
          if (queue && channel.guild.members.me.voice.channelId === channelId) continue;
          if (queue) queue.delete();
          queue = player.nodes.create(channel.guild, nodeDefaults);
          await queue.connect(channel, { group: client.user.id });
        } catch (err) {
          console.error('ما قدرت أدخل الروم:', err.message);
          if (err.code === 10003) setStay(guildId, null); // الروم انحذف
        }
      }
    } finally {
      checking = false;
    }
  }

  /* ---------- لوحة السحب ---------- */
  function pullPanel(guild) {
    const options = [...registry.keys()]
      .map((id) => guild.members.cache.get(id))
      .filter(Boolean)
      .map((m) => ({ label: m.displayName.slice(0, 100), value: m.id }));
    return new ContainerBuilder()
      .addTextDisplayComponents(text('### سحب البوتات\nادخل رومك، ثم اختر البوت'))
      .addActionRowComponents(row(
        new StringSelectMenuBuilder().setCustomId('pull').setPlaceholder('اختر بوت').addOptions(options),
      ))
      .addActionRowComponents(row(button('pull:refresh', '🔄 تحديث')));
  }

  async function pull(i) {
    const fail = (content) => i.reply({ content, flags: MessageFlags.Ephemeral });
    if (i.customId === 'pull:refresh') return i.update({ components: [pullPanel(i.guild)] });
    const channel = i.member.voice.channel;
    const target = i.values[0];
    if (!channel) return fail('ادخل روم صوتي أول');
    const bot = registry.get(target);
    if (!bot) return fail('البوت غير موجود');
    const busy = bot.isBusy(i.guildId);
    const current = i.guild.voiceStates.cache.get(target)?.channelId;
    if (busy && current !== channel.id) return fail('هذا البوت يشغل في روم ثاني');

    const move = { target, guildId: i.guildId, channelId: channel.id };
    await fail(`جاري سحب <@${target}> إلى <#${channel.id}>`);
    await bot.moveHere(move);
  }

  async function moveHere({ guildId, channelId }) {
    setStay(guildId, channelId);
    await stayHome();
  }

  client.once('clientReady', async () => {
    // نجيب أعضاء البوتات الثانية عشان نعرف مين موجود في السيرفر
    for (const guild of client.guilds.cache.values()) {
      for (const id of allIds) await guild.members.fetch(id).catch(() => {});
    }
    await stayHome();
    setInterval(stayHome, 15_000);
  });

  registry.set(botId, { client, home: HOME, isBusy, moveHere });
  client.login(token).catch((err) => {
    registry.delete(botId);
    console.error(`البوت ${n} ما دخل:`, err.message);
  });
}

const configs = [];
for (let n = 1; n <= 20; n++) {
  const token = (process.env[`DISCORD_TOKEN_${n}`] || (n === 1 ? process.env.DISCORD_TOKEN : ''))?.trim();
  if (!token) continue;
  const home = (process.env[`VOICE_CHANNEL_${n}`] || process.env.VOICE_CHANNEL || '').trim();
  // آيدي البوت موجود في أول جزء من التوكن
  configs.push({ n, token, home, botId: Buffer.from(token.split('.')[0], 'base64').toString() });
}
if (!configs.length) {
  console.error('ما فيه توكن، أضف DISCORD_TOKEN');
  process.exit(1);
}
const allIds = configs.map((c) => c.botId);

process.on('unhandledRejection', (err) => console.error(err));
configs.forEach(startBot);

if (process.env.PORT) {
  http.createServer((req, res) => res.end('ok')).listen(process.env.PORT);
}
