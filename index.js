import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import axios from 'axios';
import axiosRetry from 'axios-retry';
import cliProgress from 'cli-progress';
import { YandexMusicClient } from 'yandex-music-client/YandexMusicClient.js';
import { getTrackUrl } from 'yandex-music-client/trackUrl.js';
import config from './config.js';
import NodeID3 from 'node-id3';

axiosRetry(axios, {
    retries: 3,
    retryDelay: axiosRetry.exponentialDelay,
    retryCondition: (error) => {
        const status = error?.response?.status;
        return axiosRetry.isNetworkOrIdempotentRequestError(error) || status === 429;
    },
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DOWNLOADS_DIR = path.resolve(__dirname, 'downloads');
const MAX_CONCURRENCY = Number(process.env.DOWNLOAD_CONCURRENCY) || Math.min(16, Math.max(4, os.cpus().length * 2));

if (!config.YANDEX_MUSIC_API_TOKEN || !config.YANDEX_MUSIC_UID) {
    console.error('Нужны YANDEX_MUSIC_API_TOKEN и YANDEX_MUSIC_UID в .env');
    process.exit(1);
}

const client = new YandexMusicClient({
    BASE: 'https://api.music.yandex.net:443',
    HEADERS: {
        Authorization: `OAuth ${config.YANDEX_MUSIC_API_TOKEN}`,
        'Accept-Language': 'ru',
    },
});

function sanitizeFileName(name) {
    return name
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);
}

function parsePlaylistUrl(urlString) {
    const parsed = new URL(urlString);
    const parts = parsed.pathname.split('/').filter(Boolean);
    const usersIndex = parts.indexOf('users');
    const playlistsIndex = parts.indexOf('playlists');

    if (usersIndex === -1 || playlistsIndex === -1 || !parts[usersIndex + 1] || !parts[playlistsIndex + 1]) {
        throw new Error('Невалидная ссылка. Ожидается https://music.yandex.ru/users/<uid|login>/playlists/<kind>');
    }

    return {
        owner: parts[usersIndex + 1],
        kind: parts[playlistsIndex + 1],
    };
}

async function getPlaylistTracks(playlistUrl) {
    const { owner, kind } = parsePlaylistUrl(playlistUrl);
    const { data } = await axios.get(`https://api.music.yandex.net/users/${owner}/playlists/${kind}`, {
        headers: {
            Authorization: `OAuth ${config.YANDEX_MUSIC_API_TOKEN}`,
            'Accept-Language': 'ru',
        },
        timeout: 30_000,
    });

    const result = data?.result;
    const title = result?.title || `playlist_${kind}`;
    const tracks = (result?.tracks || [])
        .map((item) => item?.track)
        .filter(Boolean)
        .map((track) => ({
            id: track.id,
            title: track.title,
            artists: (track.artists || []).map((a) => a.name).join(', ') || 'Unknown Artist',
            coverUri: track.coverUri || track.coverUri || null,
        }));

    return { title, tracks };
}

async function streamToFile(url, outputPath) {
    const response = await axios.get(url, { responseType: 'stream', timeout: 60_000 });

    await new Promise((resolve, reject) => {
        const writer = fs.createWriteStream(outputPath);
        response.data.pipe(writer);
        writer.on('finish', resolve);
        writer.on('error', reject);
        response.data.on('error', reject);
    });
}

async function downloadCover(coverUri) {
    if (!coverUri) return null;

    const url = `https://${coverUri.replace('%%', '400x400')}`;
    const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 30_000 });
    return Buffer.from(response.data);
}

async function downloadOneTrack(track, playlistFolder) {
    const fileBase = sanitizeFileName(`${track.artists} - ${track.title}`);
    const outputPath = path.join(playlistFolder, `${fileBase}.mp3`);

    if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
        return { status: 'skipped', track, outputPath, reason: 'already exists' };
    }

    try {
        const trackUrl = await getTrackUrl(client, track.id);
        if (!trackUrl) {
            throw new Error('Не удалось получить URL трека');
        }
        await streamToFile(trackUrl, outputPath);

        try {
            const coverBuffer = await downloadCover(track.coverUri);
            if (coverBuffer) {
                const tags = {
                    title: track.title,
                    artist: track.artists,
                    APIC: coverBuffer,
                };
                NodeID3.write(tags, outputPath);
            }
        } catch {
            // ignore cover errors
        }

        return { status: 'ok', track, outputPath };
    } catch (error) {
        try {
            if (fs.existsSync(outputPath)) {
                fs.unlinkSync(outputPath);
            }
        } catch {
            // ignore cleanup errors
        }
        return { status: 'error', track, reason: error.message };
    }
}

async function runPool(items, worker, concurrency) {
    const results = [];
    let index = 0;

    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (true) {
            const currentIndex = index;
            index += 1;
            if (currentIndex >= items.length) {
                break;
            }
            results[currentIndex] = await worker(items[currentIndex], currentIndex);
        }
    });

    await Promise.all(workers);
    return results;
}

async function main() {
    const playlistUrl = "";

    if (!playlistUrl) {
        console.log('Использование: node index.js <playlist_url>');
        process.exit(1);
    }

    fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

    console.log(`Получаю плейлист: ${playlistUrl}`);
    const { title, tracks } = await getPlaylistTracks(playlistUrl);

    if (tracks.length === 0) {
        console.log('В плейлисте нет треков для скачивания');
        return;
    }

    const playlistFolder = path.join(DOWNLOADS_DIR, sanitizeFileName(title));
    fs.mkdirSync(playlistFolder, { recursive: true });

    console.log(`Плейлист: ${title}`);
    console.log(`Треков: ${tracks.length}`);
    console.log(`Конкурентность: ${MAX_CONCURRENCY}`);
    console.log(`Папка: ${playlistFolder}`);

    const progress = new cliProgress.SingleBar(
        {
            format: 'Загрузка [{bar}] {percentage}% | {value}/{total} | ok:{ok} fail:{fail} skip:{skip}',
            hideCursor: true,
            clearOnComplete: false,
        },
        cliProgress.Presets.shades_classic,
    );

    const stats = { ok: 0, fail: 0, skip: 0 };
    progress.start(tracks.length, 0, stats);

    const results = await runPool(
        tracks,
        async (track) => {
            const result = await downloadOneTrack(track, playlistFolder);

            if (result.status === 'ok') {
                stats.ok += 1;
                console.log(`[OK] ${track.artists} - ${track.title}`);
            } else if (result.status === 'skipped') {
                stats.skip += 1;
                console.log(`[SKIP] ${track.artists} - ${track.title} (${result.reason})`);
            } else {
                stats.fail += 1;
                console.log(`[FAIL] ${track.artists} - ${track.title} :: ${result.reason}`);
            }

            progress.increment(1, stats);
            return result;
        },
        MAX_CONCURRENCY,
    );

    progress.stop();

    console.log('');
    console.log('Итог:');
    console.log(`Успешно: ${stats.ok}`);
    console.log(`Пропущено: ${stats.skip}`);
    console.log(`Ошибки: ${stats.fail}`);
    console.log(`Скачано в: ${playlistFolder}`);

    if (results.every((r) => r.status !== 'ok' && r.status !== 'skipped')) {
        process.exitCode = 1;
    }
}

main().catch((error) => {
    console.error('Критическая ошибка:', error.message);
    process.exit(1);
});