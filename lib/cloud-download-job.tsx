'use client';
import { createJob, downloadJobKey, downloadQueueDetails } from './status-bar/jobs';
import { DiscAlbumIcon } from 'lucide-react';
import { prepareDiscography } from './discography-queue';
import { DiscographyContentFilter } from './discography-filter';
/**
 * Cloud download job handler (V2 API)
 */
import { getFreshAuthToken } from './auth-token';
import { errorCode } from './error-codes';
import {
    createDownloadV2,
    cancelDownloadV2,
    abortableDelay,
    getDownloadUrlV2,
    waitForDownloadV2,
    downloadFile,
    extractAlbumInfoForV2,
    extractTrackInfoForV2,
    type DownloadStatusV2,
    type DownloadRequestV2
} from './download-service-v2';
import { StatusBarProps } from '@/components/status-bar/status-bar';
import { SettingsProps } from './settings-provider';
import { type QobuzArtistResults } from './qobuz-dl';

type ArtistReleaseType = 'album' | 'epSingle' | 'live' | 'compilation';

async function getAuthToken(): Promise<string | undefined> {
    try {
        return await getFreshAuthToken();
    } catch {
        return undefined;
    }
}

/**
 * Start a cloud download using the V2 API
 */
async function runCloudDownloadJob(
    item: any,
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    settings: SettingsProps,
    toast: (toast: any) => void,
    _fetchedAlbumData?: any,
    _setFetchedAlbumData?: any,
    country?: string
): Promise<void> {
    const operationId = Symbol('cloud-download');
    const publishStatus = setStatusBar;
    setStatusBar = update => publishStatus(prev => prev.operationId === operationId
        ? (typeof update === 'function' ? update(prev) : update) : prev);
    const controller = new AbortController();
    const signal = controller.signal;
    let creation: Promise<{ id: string; accessToken?: string }> | undefined;
    let token: string | undefined;
    let cancelRequest: Promise<void> | undefined;
    let confirmCancel!: () => void;
    const cancelConfirmed = new Promise<void>(resolve => { confirmCancel = resolve; });
    const cancel = () => {
        controller.abort(new DOMException('Download cancelled', 'AbortError'));
        cancelRequest = (async () => {
            if (creation) {
                const job = await creation;
                await cancelDownloadV2(job.id, { authToken: token, accessToken: job.accessToken });
            }
            setStatusBar(prev => ({ ...prev, outcome: 'cancelled', onCancel: undefined, description: 'Cancelled' }));
            confirmCancel();
        })();
        return cancelRequest;
    };
    const isTrack = !!item.duration && !item.tracks_count;

    const quality = parseInt(settings.outputQuality || '27', 10);
    const format = settings.outputCodec || 'FLAC';
    const bitrate = settings.bitrate;
    const embedLyrics = settings.embedLyrics !== false;
    const lyricsMode = settings.lyricsMode === 'sidecar' ? 'sidecar' : 'embed';
    const downloadBooklet = settings.downloadBooklet !== false;
    const attachCover = settings.attachCover !== false;

    try {
        let request: DownloadRequestV2;

        // Detect source from the result metadata (Tidal items carry _source: 'tidal')
        const itemSource: 'qobuz' | 'tidal' = (item as any)._source === 'tidal' || (item as any).album?._source === 'tidal' ? 'tidal' : 'qobuz';

        if (isTrack) {
            const trackInfo = extractTrackInfoForV2(item, item.album);
            request = {
                albumId: trackInfo.albumId || '',
                trackId: trackInfo.trackId,
                albumTitle: trackInfo.albumTitle || 'Unknown Album',
                artistName: trackInfo.artistName || 'Unknown Artist',
                artistId: trackInfo.artistId || '',
                coverUrl: trackInfo.coverUrl || '',
                releaseDate: trackInfo.releaseDate,
                tracksCount: 1,
                quality,
                format,
                bitrate,
                embedLyrics,
                lyricsMode,
                downloadBooklet,
                attachCover,
                zipName: settings.zipName,
                trackName: settings.trackName,
                country,
                source: itemSource,
            };
        } else {
            const albumInfo = extractAlbumInfoForV2(item);
            request = {
                albumId: albumInfo.albumId || '',
                albumTitle: albumInfo.albumTitle || 'Unknown Album',
                artistName: albumInfo.artistName || 'Unknown Artist',
                artistId: albumInfo.artistId || '',
                coverUrl: albumInfo.coverUrl || '',
                releaseDate: albumInfo.releaseDate,
                tracksCount: albumInfo.tracksCount || 0,
                quality,
                format,
                bitrate,
                embedLyrics,
                lyricsMode,
                downloadBooklet,
                attachCover,
                zipName: settings.zipName,
                trackName: settings.trackName,
                country,
                source: itemSource,
            };
        }

        publishStatus(prev => ({
            ...prev,
            operationId,
            open: true,
            processing: true,
            title: `${request.artistName} - ${request.albumTitle}`,
            description: 'Creating job...',
            outcome: undefined,
            onCancel: cancel,
            progress: 0,
            server: undefined
        }));

        token = await getAuthToken();
        signal.throwIfAborted();
        creation = createDownloadV2(request, token);
        const { id: jobId, accessToken } = await creation;
        signal.throwIfAborted();

        toast({
            title: 'Download started',
            description: `${request.artistName} - ${request.albumTitle}`
        });

        const finalStatus = await waitForDownloadV2(
            jobId,
            (status: DownloadStatusV2) => {
                const serverLabel = status.claimedBy?.startsWith('vps')
                    ? 'S1'
                    : status.claimedBy?.startsWith('ec2')
                        ? 'S2'
                        : status.claimedBy?.startsWith('home')
                            ? 'S3'
                            : undefined;
                setStatusBar(prev => ({
                    ...prev,
                    description: status.description,
                    progress: status.progress,
                    server: serverLabel || prev.server
                }));
            },
            signal,
            {
                authToken: token,
                accessToken
            }
        );

        let resolvedDownloadUrl = finalStatus.downloadUrl;

        // Fetch a fresh presigned URL with retry
        if (finalStatus.fileName) {
            for (let i = 0; i < 3; i++) {
                try {
                    const freshUrl = await getDownloadUrlV2(jobId, {
                        signal,
                        authToken: token,
                        accessToken
                    });
                    resolvedDownloadUrl = freshUrl.downloadUrl;
                    break;
                } catch (err: any) {
                    signal.throwIfAborted();
                    if (err?.response?.status === 410) {
                        throw new Error('File expired on storage. Please start the download again.');
                    }
                    if (i < 2) await abortableDelay(2000, signal);
                    else console.warn('[Download] Failed to get presigned URL after retries, using raw URL:', err);
                }
            }
        }

        signal.throwIfAborted();
        if (resolvedDownloadUrl && finalStatus.fileName) {
            downloadFile(resolvedDownloadUrl, finalStatus.fileName);
        }

        setStatusBar(prev => ({
            ...prev,
            description: 'Done!',
            onCancel: undefined,
            progress: 100,
            processing: false
        }));

        toast({
            title: 'Download complete!',
            description: `${finalStatus.artistName} - ${finalStatus.albumTitle}`
        });

        setTimeout(() => {
            setStatusBar(prev => prev.processing ? prev : ({ ...prev, open: false }));
        }, 3000);

    } catch (error: any) {
        if (signal.aborted) {
            await cancelConfirmed;
            throw signal.reason;
        }
        const errorLabel = errorCode(error);

        setStatusBar(prev => ({
            ...prev,
            description: errorLabel,
            outcome: 'failed',
            onCancel: undefined,
            progress: 0,
            processing: false
        }));

        toast({
            title: 'Download error',
            description: errorLabel,
            variant: 'destructive'
        });

        setTimeout(() => {
            setStatusBar(prev => prev.processing ? prev : ({ ...prev, open: false }));
        }, 5000);
        throw error;
    }
}

/** Queue cloud and local jobs through the same scheduler and visible list. */
export async function createCloudDownloadJobV2(
    item: any,
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    settings: SettingsProps,
    toast: (toast: any) => void,
    fetchedAlbumData?: any,
    setFetchedAlbumData?: any,
    country?: string
): Promise<boolean> {
    const snapshot = { ...settings };
    const info = item.album ? extractTrackInfoForV2(item, item.album) : extractAlbumInfoForV2(item);
    return createJob(setStatusBar, typeof item.title === 'string' ? item.title : info.albumTitle || 'Download', DiscAlbumIcon,
        () => runCloudDownloadJob(item, setStatusBar, snapshot, toast, fetchedAlbumData, setFetchedAlbumData, country),
        downloadJobKey('cloud', item, snapshot, country), downloadQueueDetails(item));
}

export async function downloadArtistDiscographyV2(
    artistId: string,
    artistName: string,
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    settings: SettingsProps,
    toast: (toast: any) => void,
    country?: string,
    _authToken?: string
): Promise<void> {
    const artist = { artist: { id: artistId, name: { display: artistName } } } as QobuzArtistResults;
    const added = await prepareDiscography(artist, 'all', country, 'all',
        album => createCloudDownloadJobV2(album, setStatusBar, settings, toast, undefined, undefined, country));
    toast({ title: 'Discography queue', description: `${added} releases added to the queue` });
}

export async function downloadArtistDiscographyCloud(
    artistResults: QobuzArtistResults,
    _setArtistResults: React.Dispatch<React.SetStateAction<QobuzArtistResults | null>>,
    _fetchMore: (searchField: ArtistReleaseType, artistResults: QobuzArtistResults) => Promise<void>,
    type: ArtistReleaseType | 'all',
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    settings: SettingsProps,
    toast: (toast: any) => void,
    country?: string,
    contentFilter: DiscographyContentFilter = 'all',
    signal?: AbortSignal
): Promise<void> {
    const snapshot = { ...settings };
    const added = await prepareDiscography(artistResults, type, country, contentFilter,
        album => createCloudDownloadJobV2(album, setStatusBar, snapshot, toast, undefined, undefined, country), signal);
    toast({ title: 'Discography queue', description: added ? `${added} releases added to the queue` : 'No new matching releases to add' });
}

export const createCloudDownloadJob = createCloudDownloadJobV2;
