const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const {
  Client, GatewayIntentBits, SlashCommandBuilder, MessageFlags,
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const { Player, QueryType } = require('discord-player');
const { SoundCloudExtractor, AttachmentExtractor } = require('@discord-player/extractor');
const youtubedl = require('youtube-dl-exec');

const TMP = path.join(os.tmpdir(), 'musicbot');
const MAX_UPLOAD = 10 * 1024 * 1024; // حد الرفع للسيرفرات بدون بوست
const HOSTS = ['tiktok.com', 'x.com', 'twitter.com'];

// ننظف أي بقايا من تشغيل سابق
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});
const player = new Player(client);

// ملفات كل سيرفر المؤقتة
const guildFiles = new Map();

function removeFile(guildId, file) {
  if (!file) return;
  fs.rm(file, { force: true }, () => {});
  guildFiles.get(guildId)?.delete(file);
}
function removeAll(guildId) {
  for (const file of guildFiles.get(guildId) ?? []) removeFile(guildId, file);
}

// تشخيص الصوت
player.events.on('debug', (queue, msg) => console.log('[queue]', msg));
player.events.on('playerStart', (queue, track) => console.log('بدأ التشغيل:', track.title, track.duration));
player.events.on('playerFinish', (queue, track) => removeFile(queue.guild.id, track.metadata?.file));
player.events.on('playerSkip', (queue, track) => removeFile(queue.guild.id, track.metadata?.file));
player.events.on('emptyQueue', (queue) => removeAll(queue.guild.id));
player.events.on('queueDelete', (queue) => removeAll(queue.guild.id));
player.events.on('error', (queue, err) => console.error(err));
player.events.on('playerError', (queue, err, track) => {
  console.error(err);
  removeFile(queue.guild.id, track?.metadata?.file);
});

const commands = [
  new SlashCommandBuilder().setName('play').setDescription('شغل من ساوند كلاود')
    .addStringOption((o) => o.setName('query').setDescription('اسم المقطع أو رابطه').setRequired(true).setAutocomplete(true)),
  new SlashCommandBuilder().setName('clip').setDescription('مقطع من تيك توك أو X')
    .addStringOption((o) => o.setName('url').setDescription('الرابط').setRequired(true))
    .addStringOption((o) => o.setName('mode').setDescription('وش تبي؟').setRequired(true)
      .addChoices(
        { name: 'تشغيل الصوت', value: 'play' },
        { name: 'إرسال الفيديو', value: 'video' },
        { name: 'إرسال الصوت', value: 'audio' },
      )),
  new SlashCommandBuilder().setName('skip').setDescription('تخطي'),
  new SlashCommandBuilder().setName('stop').setDescription('إيقاف وخروج'),
  new SlashCommandBuilder().setName('queue').setDescription('قائمة الانتظار'),
].map((c) => c.setDMPermission(false).toJSON());

function isAllowed(raw) {
  try {
    const { protocol, hostname } = new URL(raw);
    return protocol === 'https:' && HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

async function download(url, audioOnly) {
  const id = randomUUID();
  const flags = {
    output: path.join(TMP, `${id}.%(ext)s`),
    noPlaylist: true,
    maxFilesize: '50M',
  };
  if (audioOnly) Object.assign(flags, { extractAudio: true, audioFormat: 'mp3' });
  else flags.format = 'best[ext=mp4][filesize<10M]/best[ext=mp4]/best';

  try {
    await youtubedl(url, flags, { timeout: 90_000 });
    const name = fs.readdirSync(TMP).find((f) => f.startsWith(id) && !f.endsWith('.part'));
    if (!name) throw new Error('ما انحمل الملف (يمكن حجمه كبير)');
    return path.join(TMP, name);
  } catch (err) {
    for (const f of fs.readdirSync(TMP)) {
      if (f.startsWith(id)) fs.rmSync(path.join(TMP, f), { force: true });
    }
    throw err;
  }
}

client.once('clientReady', async () => {
  await player.extractors.register(SoundCloudExtractor, {});
  await player.extractors.register(AttachmentExtractor, {});
  await client.application.commands.set(commands);
  console.log(player.scanDeps());
  console.log(`شغال باسم ${client.user.tag}`);
});

// روابط أزرار MP3 (الـ customId محدود بـ 100 حرف، فنخزن الرابط هنا)
const mp3Links = new Map();

function mp3Button(url) {
  const id = randomUUID();
  mp3Links.set(id, url);
  if (mp3Links.size > 500) mp3Links.delete(mp3Links.keys().next().value);
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`mp3:${id}`).setLabel('⬇️ أرسل MP3').setStyle(ButtonStyle.Secondary),
  );
}

async function sendMp3(i) {
  const url = mp3Links.get(i.customId.slice(4));
  if (!url) return i.reply({ content: 'انتهى الزر، شغل المقطع من جديد', flags: MessageFlags.Ephemeral });

  let file;
  try {
    await i.deferReply();
    file = await download(url, true);
    if (fs.statSync(file).size > MAX_UPLOAD) return await i.editReply('الملف أكبر من 10MB');
    await i.editReply({ files: [{ attachment: file, name: 'audio.mp3' }] });
  } catch (err) {
    console.error(err);
    await i.editReply('ما قدرت أحمل المقطع').catch(() => {});
  } finally {
    if (file) fs.rmSync(file, { force: true });
  }
}

// قائمة نتائج ساوند كلاود أثناء الكتابة
async function suggest(i) {
  const q = i.options.getFocused().trim();
  if (q.length < 2 || q.startsWith('http')) return i.respond([]);
  const result = await player.search(q, { searchEngine: QueryType.SOUNDCLOUD_SEARCH });
  const choices = result.tracks
    .filter((t) => t.url.length <= 100)
    .slice(0, 10)
    .map((t) => ({ name: `${t.duration} | ${t.title}`.slice(0, 100), value: t.url }));
  return i.respond(choices);
}

client.on('interactionCreate', async (i) => {
  if (i.isAutocomplete()) return suggest(i).catch(console.error);
  if (i.isButton() && i.customId.startsWith('mp3:')) {
    return sendMp3(i).catch(console.error);
  }
  if (!i.isChatInputCommand() || !i.inGuild()) return;
  const guildId = i.guildId;
  const channel = i.member.voice.channel;
  const botChannel = i.guild.members.me.voice.channelId;
  const cmd = i.commandName;
  const mode = i.options.getString('mode');
  const needsVoice = ['play', 'skip', 'stop'].includes(cmd) || mode === 'play';
  const fail = (content) => i.reply({ content, flags: MessageFlags.Ephemeral });

  try {
    if (needsVoice && !channel) return await fail('ادخل روم صوتي أول');
    if (needsVoice && botChannel && botChannel !== channel.id) return await fail('أنا في روم ثاني');

    const queue = player.nodes.get(guildId);

    if (cmd === 'skip') {
      if (!queue?.currentTrack) return await fail('ما فيه شي شغال');
      queue.node.skip();
      return await i.reply('⏭️ تم التخطي');
    }
    if (cmd === 'stop') {
      if (!queue) return await fail('ما فيه شي شغال');
      queue.delete();
      return await i.reply('⏹️ وقفت');
    }
    if (cmd === 'queue') {
      if (!queue?.currentTrack) return await fail('القائمة فاضية');
      const next = queue.tracks.toArray().slice(0, 10).map((t, n) => `${n + 1}. ${t.title}`);
      return await i.reply([`▶️ ${queue.currentTrack.title}`, ...next].join('\n').slice(0, 2000));
    }

    const nodeOptions = { leaveOnEnd: true, leaveOnEndCooldown: 60_000, leaveOnEmpty: true };

    if (cmd === 'play') {
      await i.deferReply();
      const { track } = await player.play(channel, i.options.getString('query'), {
        searchEngine: /^https?:\/\//.test(i.options.getString('query'))
          ? QueryType.AUTO
          : QueryType.SOUNDCLOUD_SEARCH,
        nodeOptions,
      });
      return await i.editReply(`🎵 أضفت: ${track.title}`);
    }

    // clip
    const url = i.options.getString('url');
    if (!isAllowed(url)) return await fail('بس روابط تيك توك و X');
    await i.deferReply();
    const file = await download(url, mode !== 'video');

    if (mode === 'play') {
      if (!guildFiles.has(guildId)) guildFiles.set(guildId, new Set());
      guildFiles.get(guildId).add(file);
      try {
        const result = await player.search(file, { searchEngine: QueryType.FILE });
        if (!result.hasTracks()) throw new Error('ما قدرت أقرأ الملف');
        result.tracks[0].setMetadata({ file });
        await player.play(channel, result, { nodeOptions });
        return await i.editReply({ content: '🎵 أضفت المقطع للقائمة', components: [mp3Button(url)] });
      } catch (err) {
        removeFile(guildId, file);
        throw err;
      }
    }

    try {
      if (fs.statSync(file).size > MAX_UPLOAD) return await i.editReply('الملف أكبر من 10MB');
      await i.editReply({ files: [file] });
    } finally {
      fs.rmSync(file, { force: true });
    }
  } catch (err) {
    console.error(err);
    const msg = 'ما قدرت أنفذ الطلب، جرب رابط أو اسم ثاني';
    if (i.deferred || i.replied) await i.editReply(msg).catch(() => {});
    else await fail(msg).catch(() => {});
  }
});

// Render (Web Service) يحتاج منفذ مفتوح
if (process.env.PORT) {
  http.createServer((req, res) => res.end('ok')).listen(process.env.PORT);
}

client.login(process.env.DISCORD_TOKEN);
