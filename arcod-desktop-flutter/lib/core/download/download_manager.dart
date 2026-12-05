import 'dart:async';
import 'dart:io';
import 'dart:math' as math;

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:path/path.dart' as p;
import 'package:uuid/uuid.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../settings/app_settings.dart';
import 'library_store.dart';
import 'local_tracker.dart';
import 'naming.dart';
import 'tagging.dart';

enum JobStatus { queued, running, done, skipped, failed, cancelled }

enum TaskKind { album, track, playlist }

bool _terminal(JobStatus s) => s == JobStatus.done || s == JobStatus.skipped || s == JobStatus.failed || s == JobStatus.cancelled;

/// Settings captured when a download is queued, so changing settings never affects a running job.
class TaskConfig {
  const TaskConfig({
    required this.downloadDir,
    required this.template,
    required this.quality,
    required this.country,
    required this.lyricsMode,
    required this.embedCover,
    required this.saveCoverFile,
    required this.onExisting,
  });

  final String downloadDir;
  final String template;
  final int quality;
  final String country;
  final LyricsMode lyricsMode;
  final bool embedCover;
  final bool saveCoverFile;
  final OnExisting onExisting;

  factory TaskConfig.from(AppSettings s) => TaskConfig(
        downloadDir: s.effectiveDownloadDir,
        template: s.template,
        quality: s.quality,
        country: s.country,
        lyricsMode: s.lyricsMode,
        embedCover: s.embedCover,
        saveCoverFile: s.saveCoverFile,
        onExisting: s.onExisting,
      );
}

class TrackJob {
  TrackJob(this.track, this.album, this.task);

  final Track track;
  final Album album;
  final DownloadTask task;

  JobStatus status = JobStatus.queued;
  String phase = 'Queued';
  int received = 0;
  int total = 0;
  String? error;
  String? path;
  int finalSize = 0;
  CancelToken? cancelToken;
  LocalTracker? tracker;

  String get key => '${track.source.name}:${track.id}';
  double get fraction {
    if (status == JobStatus.done || status == JobStatus.skipped) return 1;
    if (total <= 0) return 0;
    return (received / total).clamp(0, 1).toDouble();
  }
}

class DownloadTask {
  DownloadTask({
    required this.id,
    required this.kind,
    required this.title,
    required this.subtitle,
    required this.coverUrl,
    required this.config,
    required this.source,
    this.album,
  }) : createdAt = DateTime.now();

  final String id;
  final TaskKind kind;
  final String title;
  final String subtitle;
  final String coverUrl;
  final TaskConfig config;
  final MusicSource source;
  final Album? album;
  final DateTime createdAt;
  final List<TrackJob> jobs = [];

  LocalTracker? tracker; // album-level admission (album tasks only)
  Future<void>? _admission;
  String? admissionError;
  bool _closed = false;

  int get count => jobs.length;
  int get completed => jobs.where((j) => j.status == JobStatus.done || j.status == JobStatus.skipped).length;
  int get failed => jobs.where((j) => j.status == JobStatus.failed).length;
  bool get finished => jobs.isNotEmpty && jobs.every((j) => _terminal(j.status));
  bool get running => jobs.any((j) => j.status == JobStatus.running);
  bool get hasQueued => jobs.any((j) => j.status == JobStatus.queued);

  double get progress {
    if (jobs.isEmpty) return 0;
    return jobs.fold<double>(0, (a, j) => a + j.fraction) / jobs.length;
  }

  JobStatus get status {
    if (!finished) return running || jobs.any((j) => j.status == JobStatus.done) ? JobStatus.running : JobStatus.queued;
    if (failed > 0) return JobStatus.failed;
    if (jobs.every((j) => j.status == JobStatus.cancelled)) return JobStatus.cancelled;
    if (jobs.any((j) => j.status == JobStatus.cancelled)) return JobStatus.cancelled;
    return JobStatus.done;
  }
}

/// Downloads tracks to disk: resolves audio through Arcod's egress, resumes interrupted
/// transfers, tags files and names them from the user's template.
class DownloadManager extends ChangeNotifier {
  DownloadManager({
    required this.api,
    required this.audioDio,
    required this.settings,
    required this.library,
    this.retryDelay = const Duration(milliseconds: 600),
    this.maxRateLimitWait = const Duration(seconds: 90),
  });

  final ArcodApi api;
  final Dio audioDio;
  final AppSettings Function() settings;
  final LibraryStore library;
  final Duration retryDelay;

  /// Longest server-requested wait we will sit through automatically.
  final Duration maxRateLimitWait;

  final List<DownloadTask> tasks = [];
  final Map<String, Future<Uint8List?>> _covers = {};
  int _running = 0;
  Timer? _notifyTimer;
  bool _disposed = false;

  // ───────────────────────── public API ─────────────────────────

  DownloadTask enqueueAlbum(Album album) {
    final tracks = album.tracks.where((t) => t.streamable || t.source == MusicSource.tidal).toList();
    final task = _newTask(
      kind: TaskKind.album,
      title: album.displayTitle,
      subtitle: album.artistName,
      cover: album.coverSmall,
      source: album.source,
      album: album,
    );
    for (final t in tracks) {
      task.jobs.add(TrackJob(t, t.album ?? album, task));
    }
    _register(task);
    return task;
  }

  DownloadTask enqueueTrack(Track track) {
    final album = track.album ?? Album(id: '', title: 'Singles', artistName: track.artistName, source: track.source);
    final task = _newTask(
      kind: TaskKind.track,
      title: track.displayTitle,
      subtitle: track.artistName,
      cover: album.coverSmall,
      source: track.source,
    );
    task.jobs.add(TrackJob(track, album, task));
    _register(task);
    return task;
  }

  DownloadTask enqueuePlaylist(String name, List<Track> tracks) {
    final source = tracks.isEmpty ? MusicSource.qobuz : tracks.first.source;
    final task = _newTask(
      kind: TaskKind.playlist,
      title: name,
      subtitle: '${tracks.length} tracks',
      cover: tracks.isEmpty ? '' : (tracks.first.album?.coverSmall ?? ''),
      source: source,
    );
    for (final t in tracks.where((t) => t.streamable || t.source == MusicSource.tidal)) {
      final album = t.album ?? Album(id: '', title: name, artistName: t.artistName, source: t.source);
      task.jobs.add(TrackJob(t, album, task));
    }
    _register(task);
    return task;
  }

  void cancelTask(DownloadTask task) {
    for (final j in task.jobs) {
      _cancelJob(j);
    }
    _finalizeTask(task);
    _notify();
  }

  void cancelJob(TrackJob job) {
    _cancelJob(job);
    _finalizeTask(job.task);
    _notify();
  }

  void retryFailed(DownloadTask task) {
    var any = false;
    for (final j in task.jobs) {
      if (j.status == JobStatus.failed || j.status == JobStatus.cancelled) {
        j.status = JobStatus.queued;
        j.phase = 'Queued';
        j.error = null;
        j.received = 0;
        j.total = 0;
        any = true;
      }
    }
    if (any) {
      task._closed = false;
      task._admission = null;
      task.admissionError = null;
      task.tracker = null;
      _pump();
      _notify();
    }
  }

  void removeFinished() {
    tasks.removeWhere((t) => t.finished);
    _notify();
  }

  void removeTask(DownloadTask task) {
    cancelTask(task);
    tasks.remove(task);
    _notify();
  }

  bool get busy => tasks.any((t) => !t.finished);

  /// Queued / running state of a track that is currently in the queue, else null.
  JobStatus? activeStatus(String trackKey) {
    for (final t in tasks) {
      for (final j in t.jobs) {
        if (j.key == trackKey && (j.status == JobStatus.queued || j.status == JobStatus.running)) return j.status;
      }
    }
    return null;
  }

  /// Resolves when nothing is queued or running (used by tests and on shutdown).
  Future<void> waitForIdle({Duration timeout = const Duration(minutes: 2)}) async {
    final deadline = DateTime.now().add(timeout);
    while (busy || _running > 0) {
      if (DateTime.now().isAfter(deadline)) throw TimeoutException('downloads did not finish');
      await Future<void>.delayed(const Duration(milliseconds: 25));
    }
  }

  // ───────────────────────── scheduling ─────────────────────────

  DownloadTask _newTask({
    required TaskKind kind,
    required String title,
    required String subtitle,
    required String cover,
    required MusicSource source,
    Album? album,
  }) =>
      DownloadTask(
        id: const Uuid().v4(),
        kind: kind,
        title: title,
        subtitle: subtitle,
        coverUrl: cover,
        config: TaskConfig.from(settings()),
        source: source,
        album: album,
      );

  void _register(DownloadTask task) {
    tasks.insert(0, task);
    _precheckExisting(task);
    _pump();
    _notify();
  }

  /// Marks tracks that already exist on disk as skipped *before* any network call, so an
  /// already-complete album never costs admission or stream quota.
  void _precheckExisting(DownloadTask task) {
    if (task.config.onExisting != OnExisting.skip) return;
    for (final j in task.jobs) {
      final path = _destinationFor(j, expectedFormat(task.config.quality, task.source));
      if (File(path).existsSync()) {
        j.status = JobStatus.skipped;
        j.phase = 'Already downloaded';
        j.path = path;
        _recordLibrary(j, path, expectedFormat(task.config.quality, task.source));
      }
    }
  }

  static String expectedFormat(int quality, MusicSource source) =>
      source == MusicSource.tidal ? 'FLAC' : (quality == 5 ? 'MP3' : 'FLAC');

  void _pump() {
    if (_disposed) return;
    final limit = settings().parallelTracks.clamp(1, 4);
    while (_running < limit) {
      TrackJob? next;
      for (final t in tasks.reversed) {
        // Oldest task first.
        for (final j in t.jobs) {
          if (j.status == JobStatus.queued) {
            next = j;
            break;
          }
        }
        if (next != null) break;
      }
      if (next == null) return;
      final job = next;
      job.status = JobStatus.running;
      job.phase = 'Starting…';
      _running++;
      unawaited(_run(job).whenComplete(() {
        _running--;
        _finalizeTask(job.task);
        _pump();
        _notify();
      }));
    }
  }

  void _cancelJob(TrackJob j) {
    if (_terminal(j.status)) return;
    final wasRunning = j.status == JobStatus.running;
    j.status = JobStatus.cancelled;
    j.phase = 'Cancelled';
    j.cancelToken?.cancel('cancelled');
    if (!wasRunning) j.received = 0;
  }

  // ───────────────────────── one track ─────────────────────────

  String _destinationFor(TrackJob job, String format) {
    final album = job.album;
    final multiDisc = album.mediaCount > 1 ||
        album.tracks.any((t) => t.mediaNumber > 1) ||
        job.task.jobs.any((j) => j.track.mediaNumber > 1);
    return buildFullPath(
      job.task.config.downloadDir,
      job.task.config.template,
      NamingContext(track: job.track, album: album, format: format, qualityId: job.task.config.quality, multiDisc: multiDisc),
      separator: Platform.pathSeparator,
    );
  }

  Future<void> _run(TrackJob job) async {
    final task = job.task;
    final cfg = task.config;
    job.cancelToken = CancelToken();
    try {
      await _ensureAdmission(job);
      _throwIfCancelled(job);

      var format = expectedFormat(cfg.quality, job.track.source);
      var dest = _destinationFor(job, format);

      if (File(dest).existsSync()) {
        switch (cfg.onExisting) {
          case OnExisting.skip:
            job.status = JobStatus.skipped;
            job.phase = 'Already downloaded';
            job.path = dest;
            _recordLibrary(job, dest, format);
            return;
          case OnExisting.keepBoth:
            dest = withNumericSuffix(dest, (x) => File(x).existsSync());
          case OnExisting.overwrite:
            break;
        }
      }
      await Directory(p.dirname(dest)).create(recursive: true);

      var part = '$dest.part';
      if (job.track.source == MusicSource.tidal) {
        job.phase = 'Downloading';
        await _downloadTidal(job, part);
      } else {
        final ticket = await _resolveTicket(job);
        final actual = ticket.isFlac ? 'FLAC' : 'MP3';
        if (actual != format) {
          // The server delivered a different container than requested; name the file honestly.
          format = actual;
          final old = part;
          dest = _destinationFor(job, format);
          if (File(dest).existsSync() && cfg.onExisting == OnExisting.skip) {
            job.status = JobStatus.skipped;
            job.phase = 'Already downloaded';
            job.path = dest;
            _recordLibrary(job, dest, format);
            return;
          }
          await Directory(p.dirname(dest)).create(recursive: true);
          part = '$dest.part';
          final oldFile = File(old);
          if (await oldFile.exists() && !await File(part).exists()) await oldFile.rename(part);
        }
        job.phase = 'Downloading';
        await _downloadQobuz(job, part, ticket);
      }
      _throwIfCancelled(job);
      await _verifyAudio(part, format);

      job.phase = 'Tagging';
      _notify();
      final cover = cfg.embedCover || cfg.saveCoverFile ? await _coverFor(job.album) : null;
      LyricsResult? lyrics;
      if (cfg.lyricsMode != LyricsMode.off) {
        job.phase = 'Lyrics';
        _notify();
        lyrics = await api.lyrics(
          title: job.track.title,
          artist: job.track.artistName,
          album: job.album.title,
          duration: job.track.duration,
        );
      }
      _throwIfCancelled(job);

      final embedLyrics = lyrics != null && (cfg.lyricsMode == LyricsMode.embed || cfg.lyricsMode == LyricsMode.both);
      final tags = _tagsFor(job, embedLyrics ? lyrics.text : '');
      if (format == 'FLAC') {
        await writeFlacTags(part, tags, cover: cfg.embedCover ? cover : null);
      } else {
        await writeMp3Tags(part, tags, cover: cfg.embedCover ? cover : null);
      }

      _throwIfCancelled(job);
      final finalFile = File(dest);
      if (await finalFile.exists()) await finalFile.delete();
      await File(part).rename(dest);
      job.path = dest;
      job.finalSize = await File(dest).length();

      if (lyrics != null && (cfg.lyricsMode == LyricsMode.sidecar || cfg.lyricsMode == LyricsMode.both)) {
        final base = dest.substring(0, dest.lastIndexOf('.'));
        await File('$base.${lyrics.synced ? 'lrc' : 'txt'}').writeAsString(lyrics.text);
      }
      if (cfg.saveCoverFile && cover != null) {
        final coverFile = File(p.join(p.dirname(dest), 'cover${imageMime(cover) == 'image/png' ? '.png' : '.jpg'}'));
        if (!await coverFile.exists()) await coverFile.writeAsBytes(cover);
      }

      _recordLibrary(job, dest, format);
      job.status = JobStatus.done;
      job.phase = 'Done';
      job.received = job.total = job.finalSize;
    } on _Cancelled {
      job.status = JobStatus.cancelled;
      job.phase = 'Cancelled';
    } on ApiException catch (e) {
      if (e.code == 'CANCELLED' || job.status == JobStatus.cancelled) {
        job.status = JobStatus.cancelled;
        job.phase = 'Cancelled';
      } else {
        _fail(job, e.message, network: e.status == 0);
      }
    } on DioException catch (e) {
      if (e.type == DioExceptionType.cancel || job.status == JobStatus.cancelled) {
        job.status = JobStatus.cancelled;
        job.phase = 'Cancelled';
      } else {
        _fail(job, 'Network error while downloading.', network: true);
      }
    } on FileSystemException catch (e) {
      _fail(job, 'Could not write the file: ${e.osError?.message ?? e.message}');
    } on FlacFormatException {
      _fail(job, 'The downloaded file is not valid FLAC audio.');
    } catch (e) {
      _fail(job, 'Unexpected error: $e');
    } finally {
      job.cancelToken = null;
      if (job.task.kind != TaskKind.album) await _finishJobTracker(job);
      _notify();
    }
  }

  void _fail(TrackJob job, String message, {bool network = false}) {
    job.status = JobStatus.failed;
    job.error = message;
    job.phase = 'Failed';
    if (network) job.phase = 'Failed (network)';
  }

  void _throwIfCancelled(TrackJob job) {
    if (job.status == JobStatus.cancelled || (job.cancelToken?.isCancelled ?? false)) throw _Cancelled();
  }

  // ───────────────────────── admission / tracking ─────────────────────────

  Map<String, dynamic> _trackingMetadata(DownloadTask task, {TrackJob? job}) {
    final cfg = task.config;
    final format = expectedFormat(cfg.quality, task.source);
    final album = job?.album ?? task.album;
    final track = job?.track;
    String? coverUrl = album?.coverSmall;
    if (coverUrl != null && !coverUrl.startsWith('http')) coverUrl = null;
    String lyricsModeValue = cfg.lyricsMode == LyricsMode.sidecar ? 'sidecar' : 'embed';
    return {
      'albumId': album?.id ?? '',
      if (track != null) 'trackId': track.id,
      'albumTitle': _clip(album?.displayTitle ?? task.title, 300),
      'artistName': _clip(album?.artistName ?? task.subtitle, 300),
      'artistId': RegExp(r'^\d{1,20}$').hasMatch(album?.artistId ?? '') ? album!.artistId : '',
      'coverUrl': ?coverUrl,
      if ((album?.releaseDate ?? '').isNotEmpty) 'releaseDate': album!.releaseDate,
      'tracksCount': track != null ? 1 : math.max(1, task.jobs.length),
      'quality': cfg.quality,
      'format': format,
      if (format == 'MP3') 'bitrate': 320,
      'embedLyrics': cfg.lyricsMode != LyricsMode.off,
      'lyricsMode': lyricsModeValue,
      'attachCover': cfg.embedCover,
      if (track != null) 'trackName': _clip(track.displayTitle, 200),
      'country': (cfg.country.length == 2 ? cfg.country : 'FR').toUpperCase(),
    };
  }

  static String _clip(String s, int max) {
    final clean = s.replaceAll(RegExp(r'[\u0000-\u001F\u007F]'), ' ').trim();
    return clean.length > max ? clean.substring(0, max) : clean;
  }

  bool _trackable(Map<String, dynamic> meta) => RegExp(r'^[a-zA-Z0-9_-]{1,120}$').hasMatch((meta['albumId'] ?? '').toString());

  Future<void> _ensureAdmission(TrackJob job) async {
    final task = job.task;
    if (task.kind == TaskKind.album) {
      task._admission ??= () async {
        final meta = _trackingMetadata(task);
        if (!_trackable(meta)) return;
        final tracker = LocalTracker(api, meta);
        task.tracker = tracker;
        try {
          await tracker.start();
        } on ApiException catch (e) {
          task.admissionError = e.message;
          rethrow;
        }
      }();
      try {
        await task._admission;
      } on ApiException catch (e) {
        throw ApiException(status: e.status, code: e.code, message: task.admissionError ?? e.message, retryAfterSeconds: e.retryAfterSeconds);
      }
    } else {
      final meta = _trackingMetadata(task, job: job);
      if (!_trackable(meta)) return;
      final tracker = LocalTracker(api, meta);
      job.tracker = tracker;
      await tracker.start();
    }
  }

  Future<void> _finishJobTracker(TrackJob job) async {
    final t = job.tracker;
    if (t == null) return;
    switch (job.status) {
      case JobStatus.done:
      case JobStatus.skipped:
        await t.complete(fileName: p.basename(job.path ?? 'track'), fileSize: job.finalSize);
      case JobStatus.cancelled:
        await t.cancel();
      case JobStatus.failed:
        await t.fail(network: job.phase.contains('network'));
      default:
        t.dispose();
    }
    job.tracker = null;
  }

  /// Closes the album-level attempt once every track reached a terminal state.
  void _finalizeTask(DownloadTask task) {
    if (task._closed || !task.finished) return;
    task._closed = true;
    final t = task.tracker;
    if (t == null) return;
    unawaited(() async {
      if (task.failed > 0) {
        await t.fail(network: task.jobs.any((j) => j.phase.contains('network')));
      } else if (task.jobs.any((j) => j.status == JobStatus.cancelled)) {
        await t.cancel();
      } else {
        final bytes = task.jobs.fold<int>(0, (a, j) => a + j.finalSize);
        final name = sanitizeSegment('${task.subtitle} - ${task.title}', maxLength: 200);
        await t.complete(fileName: name, fileSize: bytes);
      }
    }());
  }

  void _taskProgress(DownloadTask task) => task.tracker?.progress(task.progress * 100);

  // ───────────────────────── audio transfer ─────────────────────────

  Future<StreamTicket> _resolveTicket(TrackJob job) async {
    var waited = 0;
    for (var attempt = 0;; attempt++) {
      _throwIfCancelled(job);
      try {
        return await api.streamTicket(job.track.id, job.task.config.quality);
      } on ApiException catch (e) {
        if (e.isRateLimited && e.retryAfterSeconds != null) {
          final wait = Duration(seconds: e.retryAfterSeconds!.clamp(1, 24 * 3600));
          if (wait > maxRateLimitWait || waited >= 3) {
            throw ApiException(
              status: 429,
              code: 'RATE_LIMITED',
              message: 'Rate limit reached. Try again in ${_human(wait)}.',
              retryAfterSeconds: e.retryAfterSeconds,
            );
          }
          waited++;
          await _sleepVisible(job, wait, 'Rate limited');
          continue;
        }
        if ((e.status == 0 || e.status >= 500) && attempt < 2) {
          await Future<void>.delayed(retryDelay * (attempt + 1));
          continue;
        }
        rethrow;
      }
    }
  }

  Future<void> _sleepVisible(TrackJob job, Duration total, String label) async {
    var left = total.inSeconds;
    while (left > 0) {
      _throwIfCancelled(job);
      job.phase = '$label — retrying in ${left}s';
      _notify();
      await Future<void>.delayed(const Duration(seconds: 1));
      left--;
    }
  }

  static String _human(Duration d) {
    if (d.inMinutes >= 1) return '${d.inMinutes} min';
    return '${d.inSeconds} s';
  }

  Future<void> _downloadQobuz(TrackJob job, String partPath, StreamTicket initial) async {
    var ticket = initial;
    final part = File(partPath);
    Object? lastError;
    for (var attempt = 0; attempt < 5; attempt++) {
      _throwIfCancelled(job);
      var existing = await part.exists() ? await part.length() : 0;
      try {
        final res = await audioDio.get<ResponseBody>(
          ticket.url,
          cancelToken: job.cancelToken,
          options: Options(
            responseType: ResponseType.stream,
            headers: {if (existing > 0) 'Range': 'bytes=$existing-'},
            validateStatus: (s) => s != null && ((s >= 200 && s < 300) || s == 416),
          ),
        );
        final status = res.statusCode ?? 200;
        if (status == 416) {
          // Our partial file does not fit the object: start over.
          await part.delete();
          continue;
        }
        var append = status == 206 && existing > 0;
        if (!append) existing = 0;
        final lengthHeader = int.tryParse(res.headers.value('content-length') ?? '');
        int? totalSize;
        final contentRange = res.headers.value('content-range');
        if (contentRange != null) {
          final m = RegExp(r'/(\d+)$').firstMatch(contentRange);
          if (m != null) totalSize = int.parse(m.group(1)!);
        }
        totalSize ??= lengthHeader == null ? null : existing + lengthHeader;
        job.total = totalSize ?? 0;
        job.received = existing;

        final written = await _pipeToFile(res.data!, part, append: append, job: job, base: existing);
        if (totalSize != null && existing + written < totalSize) {
          throw const _Truncated();
        }
        return;
      } on DioException catch (e) {
        if (e.type == DioExceptionType.cancel) rethrow;
        lastError = e;
        final code = e.response?.statusCode;
        if (code == 403 || code == 410 || code == 401) {
          // Signed URL expired: ask for a fresh one and continue from the partial file.
          ticket = await _resolveTicket(job);
        } else if (code == 404) {
          throw ApiException(status: 404, code: 'NOT_FOUND', message: 'This track is not available for download.');
        } else if (code == 429) {
          final retry = int.tryParse(e.response?.headers.value('retry-after') ?? '') ?? 5;
          await _sleepVisible(job, Duration(seconds: retry.clamp(1, 60)), 'Rate limited');
        }
      } on _Truncated catch (e) {
        lastError = e; // resume from what we have
      } on SocketException catch (e) {
        lastError = e;
      } on HttpException catch (e) {
        lastError = e;
      }
      job.phase = 'Connection interrupted — retrying (${attempt + 1}/4)';
      _notify();
      await Future<void>.delayed(retryDelay * (attempt + 1));
    }
    if (lastError is DioException) throw lastError;
    throw ApiException(status: 0, code: 'NETWORK', message: 'The download kept being interrupted. Please try again.');
  }

  Future<void> _downloadTidal(TrackJob job, String partPath) async {
    Object? lastError;
    for (var attempt = 0; attempt < 2; attempt++) {
      _throwIfCancelled(job);
      try {
        final res = await api.tidalDownload(job.track.id, job.task.config.quality, cancel: job.cancelToken);
        final len = int.tryParse(res.headers.value('content-length') ?? '');
        job.total = len ?? 0;
        job.received = 0;
        final written = await _pipeToFile(res.data!, File(partPath), append: false, job: job, base: 0);
        if (len != null && written < len) throw const _Truncated();
        return;
      } on DioException catch (e) {
        if (e.type == DioExceptionType.cancel) rethrow;
        lastError = e;
      } on _Truncated catch (e) {
        lastError = e;
      } on SocketException catch (e) {
        lastError = e;
      }
      await Future<void>.delayed(retryDelay);
    }
    if (lastError is DioException) throw lastError;
    throw ApiException(status: 0, code: 'NETWORK', message: 'The download was interrupted. Please try again.');
  }

  /// Streams [body] into [file]; returns the bytes written by this call.
  Future<int> _pipeToFile(ResponseBody body, File file, {required bool append, required TrackJob job, required int base}) async {
    final raf = await file.open(mode: append ? FileMode.append : FileMode.write);
    var written = 0;
    var lastUi = DateTime.fromMillisecondsSinceEpoch(0);
    try {
      await for (final chunk in body.stream) {
        if (job.status == JobStatus.cancelled) throw _Cancelled();
        await raf.writeFrom(chunk);
        written += chunk.length;
        job.received = base + written;
        final now = DateTime.now();
        if (now.difference(lastUi) > const Duration(milliseconds: 150)) {
          lastUi = now;
          _taskProgress(job.task);
          _notify();
        }
      }
      await raf.flush();
    } finally {
      await raf.close();
    }
    return written;
  }

  Future<void> _verifyAudio(String path, String format) async {
    final f = File(path);
    final size = await f.length();
    if (size < 4096) throw ApiException(status: 502, code: 'EMPTY', message: 'The server returned an empty or incomplete file.');
    final raf = await f.open();
    try {
      final head = await raf.read(4);
      final isId3 = head.length >= 3 && head[0] == 0x49 && head[1] == 0x44 && head[2] == 0x33;
      final isFlac = head.length >= 4 && head[0] == 0x66 && head[1] == 0x4C && head[2] == 0x61 && head[3] == 0x43;
      final isMpegSync = head.length >= 2 && head[0] == 0xFF && (head[1] & 0xE0) == 0xE0;
      final ok = format == 'FLAC' ? (isFlac || isId3) : (isId3 || isMpegSync);
      if (!ok) {
        await raf.close();
        await f.delete();
        throw ApiException(status: 502, code: 'BAD_AUDIO', message: 'The server did not return audio data. Please try again.');
      }
    } finally {
      try {
        await raf.close();
      } catch (_) {}
    }
  }

  // ───────────────────────── metadata helpers ─────────────────────────

  TrackTags _tagsFor(TrackJob job, String lyrics) {
    final t = job.track;
    final a = job.album;
    final total = a.tracksCount > 0 ? a.tracksCount : a.tracks.length;
    return TrackTags(
      title: t.displayTitle,
      artist: t.artistName.isNotEmpty ? t.artistName : a.artistName,
      album: a.displayTitle,
      albumArtist: a.artistName,
      trackNumber: t.trackNumber,
      totalTracks: total,
      discNumber: t.mediaNumber,
      totalDiscs: a.mediaCount,
      date: a.releaseDate,
      genre: a.genre,
      label: a.label,
      copyright: t.copyright.isNotEmpty ? t.copyright : a.copyright,
      isrc: t.isrc,
      upc: a.upc,
      composer: t.composer,
      lyrics: lyrics,
    );
  }

  Future<Uint8List?> _coverFor(Album album) {
    final key = '${album.source.name}:${album.id}:${album.coverLarge}';
    return _covers.putIfAbsent(key, () async {
      Future<Uint8List?> fetch(String url) async {
        if (url.isEmpty) return null;
        try {
          final res = await audioDio.get<List<int>>(url,
              options: Options(responseType: ResponseType.bytes, receiveTimeout: const Duration(seconds: 30)));
          final data = Uint8List.fromList(res.data ?? const []);
          return data.length > 1000 ? data : null;
        } catch (_) {
          return null;
        }
      }

      final original = await fetch(album.coverOriginal);
      // Original artwork can be enormous; FLAC picture blocks cap at 16 MB.
      if (original != null && original.length < 12 * 1024 * 1024) return original;
      return fetch(album.coverLarge);
    });
  }

  void _recordLibrary(TrackJob job, String path, String format) {
    library.add(LibraryEntry(
      trackKey: job.key,
      path: path,
      albumId: job.album.id,
      title: job.track.displayTitle,
      artist: job.track.artistName,
      album: job.album.displayTitle,
      format: format,
      quality: job.task.config.quality,
      at: DateTime.now(),
      size: File(path).existsSync() ? File(path).lengthSync() : 0,
    ));
  }

  // ───────────────────────── notifications ─────────────────────────

  void _notify() {
    if (_disposed || (_notifyTimer?.isActive ?? false)) return;
    _notifyTimer = Timer(const Duration(milliseconds: 120), () {
      if (!_disposed) notifyListeners();
    });
  }

  @override
  void dispose() {
    _disposed = true;
    _notifyTimer?.cancel();
    for (final t in tasks) {
      t.tracker?.dispose();
      for (final j in t.jobs) {
        j.cancelToken?.cancel('shutdown');
        j.tracker?.dispose();
      }
    }
    super.dispose();
  }
}

class _Cancelled implements Exception {}

class _Truncated implements Exception {
  const _Truncated();
}
