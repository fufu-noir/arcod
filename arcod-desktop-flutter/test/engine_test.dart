import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:arcod_desktop/core/api/api_client.dart';
import 'package:arcod_desktop/core/api/models.dart';
import 'package:arcod_desktop/core/download/download_manager.dart';
import 'package:arcod_desktop/core/download/library_store.dart';
import 'package:arcod_desktop/core/settings/app_settings.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/stub_server.dart';

Future<ProcessResult> _run(String exe, List<String> args) => Process.run(exe, args, stdoutEncoding: utf8, stderrEncoding: utf8);

Future<String> _audioMd5(String path) async {
  final r = await _run('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:a', '-f', 'md5', '-']);
  return r.stdout.toString().trim();
}

Future<Map<String, String>> _tags(String path) async {
  final r = await _run('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', path]);
  final info = jsonDecode(r.stdout.toString()) as Map<String, dynamic>;
  final tags = ((info['format'] as Map)['tags'] as Map?) ?? {};
  return tags.map((k, v) => MapEntry(k.toString().toLowerCase(), v.toString()));
}

void main() {
  late Directory tmp;
  late StubServer stub;
  late Uint8List flac;
  late Uint8List mp3;
  late String flacMd5;
  late String sourceFlacPath;

  setUpAll(() async {
    tmp = await Directory.systemTemp.createTemp('arcod_engine_test');
    sourceFlacPath = '${tmp.path}/source.flac';
    var r = await _run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=6:c=white:r=44100', '-c:a', 'flac', '-y', sourceFlacPath]);
    expect(r.exitCode, 0, reason: r.stderr.toString());
    r = await _run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libmp3lame', '-b:a', '320k', '-y', '${tmp.path}/source.mp3']);
    expect(r.exitCode, 0, reason: r.stderr.toString());
    r = await _run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=600x600', '-frames:v', '1', '-y', '${tmp.path}/cover.jpg']);
    expect(r.exitCode, 0, reason: r.stderr.toString());
    flac = await File(sourceFlacPath).readAsBytes();
    mp3 = await File('${tmp.path}/source.mp3').readAsBytes();
    flacMd5 = await _audioMd5(sourceFlacPath);
    expect(flac.length, greaterThan(100000), reason: 'needs a file big enough to interrupt mid-transfer');
    stub = await StubServer.start(flac: flac, mp3: mp3, cover: await File('${tmp.path}/cover.jpg').readAsBytes());
  });

  tearDownAll(() async {
    await stub.close();
    await tmp.delete(recursive: true);
  });

  late Directory out;
  late LibraryStore library;
  late DownloadManager manager;
  late ArcodApi api;
  var settings = const AppSettings();

  setUp(() async {
    out = await Directory('${tmp.path}/out_${DateTime.now().microsecondsSinceEpoch}').create();
    library = await LibraryStore.open(Directory('${out.path}/.state'));
    settings = AppSettings(downloadDir: '${out.path}/music', country: 'FR');
    stub
      ..resetCounters()
      ..dropAfterBytes = -1
      ..expireFirstAudioRequest = false
      ..denyAdmission = false
      ..ticketRateLimitHits = 0
      ..ticketRetryAfter = 1
      ..slowAudio = false
      ..trackingEvents.clear()
      ..streamRequests.clear()
      ..audioRequests.clear()
      ..tidalRequests.clear()
      ..lyricsRequests.clear()
      ..badClientRequests.clear();
    api = ArcodApi(tokenProvider: ({bool forceRefresh = false}) async => 'test-token', country: () => settings.country, baseUrl: stub.base);
    final audio = Dio(BaseOptions(headers: {'User-Agent': 'ArcodDesktop/0.1.0'}));
    manager = DownloadManager(
      api: api,
      audioDio: audio,
      settings: () => settings,
      library: library,
      retryDelay: const Duration(milliseconds: 20),
      maxRateLimitWait: const Duration(seconds: 5),
    );
  });

  tearDown(() {
    manager.dispose();
    library.dispose();
  });

  List<String> files(String ext) => out
      .listSync(recursive: true)
      .whereType<File>()
      .where((f) => f.path.endsWith(ext) && !f.path.contains('.state'))
      .map((f) => f.path.substring(out.path.length + 1).replaceAll('\\', '/'))
      .toList()
    ..sort();

  group('API client', () {
    test('sends client contract headers and parses search results (malformed items skipped)', () async {
      final res = await api.search('test');
      expect(stub.badClientRequests, isEmpty);
      expect(stub.lastSearchQuery, 'test');
      expect(res.albums.total, 120);
      expect(res.albums.items.first.title, 'Alpha');
      expect(res.albums.items.first.explicit, isTrue);
      expect(res.albums.hasMore, isTrue);
      expect(res.tracks.items.single.album?.title, 'Beta Album');
      expect(res.artists.items.single.albumsCount, 7);
    });

    test('album: tracks inherit album metadata; disc numbers preserved', () async {
      final album = await api.album('abc123album');
      expect(album.displayTitle, 'Test Album (Deluxe)');
      expect(album.year, '2020');
      expect(album.mediaCount, 2);
      expect(album.tracks, hasLength(4));
      expect(album.tracks.every((t) => t.album?.id == 'abc123album'), isTrue);
      expect(album.tracks.map((t) => t.mediaNumber), [1, 1, 2, 2]);
      expect(album.coverOriginal, endsWith('abc_org.jpg'));
    });

    test('artist page and release list (name as {display}, quality under audio_info)', () async {
      final artist = await api.artist('77');
      expect(artist.name, 'The Testers');
      expect(artist.biography, 'Bio text');
      expect(artist.imageUrl, contains('abc123.jpg'));
      final releases = await api.artistReleases('77');
      expect(releases.items.single.title, 'Release One');
      expect(releases.items.single.artistName, 'The Testers');
      expect(releases.items.single.maxBitDepth, 24);
      expect(releases.items.single.releaseDate, '2019-01-01');
      expect(releases.hasMore, isFalse);
    });

    test('maps 404 and 401 to ApiException', () async {
      await expectLater(api.album('missing'), throwsA(isA<ApiException>().having((e) => e.status, 'status', 404)));
      final noAuth = ArcodApi(tokenProvider: ({bool forceRefresh = false}) async => null, country: () => '', baseUrl: stub.base);
      await expectLater(noAuth.search('x'), throwsA(isA<ApiException>().having((e) => e.isAuth, 'isAuth', true)));
    });
  });

  group('album download', () {
    test('names files from the template, tags them, saves cover, reports to the backend', () async {
      final album = await api.album('abc123album');
      final task = manager.enqueueAlbum(album);
      await manager.waitForIdle();

      expect(task.failed, 0, reason: task.jobs.map((j) => j.error).toList().toString());
      expect(task.completed, 4);
      expect(files('.flac'), [
        'music/The Testers/Test Album (Deluxe) (2020)/1-01 - Café - Intro.flac',
        'music/The Testers/Test Album (Deluxe) (2020)/1-02 - Song 2 (Live).flac',
        'music/The Testers/Test Album (Deluxe) (2020)/2-01 - Café - Intro.flac',
        'music/The Testers/Test Album (Deluxe) (2020)/2-02 - Song 2 (Live).flac',
      ]);
      expect(files('.part'), isEmpty);
      expect(files('cover.jpg'), ['music/The Testers/Test Album (Deluxe) (2020)/cover.jpg']);

      final first = '${out.path}/music/The Testers/Test Album (Deluxe) (2020)/1-01 - Café - Intro.flac';
      final t = await _tags(first);
      expect(t['title'], 'Café: Intro');
      expect(t['album'], 'Test Album (Deluxe)');
      expect(t['album_artist'] ?? t['albumartist'], 'The Testers');
      expect(t['track'] ?? t['tracknumber'], '1');
      expect(t['disc'] ?? t['discnumber'], '1');
      expect(t['date'], '2020-03-15');
      expect(t['lyrics'], contains('Hello é'));
      expect(await _audioMd5(first), flacMd5, reason: 'audio payload must be bit-exact');
      final streams = jsonDecode((await _run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', first])).stdout.toString())['streams'] as List;
      expect(streams.any((s) => s['codec_type'] == 'video'), isTrue, reason: 'cover embedded');

      // library index
      expect(library.has('qobuz:9101'), isTrue);

      // backend protocol: one admission for the whole album, then completion
      final events = stub.trackingEvents;
      expect(events.first['action'], 'start');
      expect(events.first['sequence'], 0);
      expect(events.first['tracksCount'], 4);
      expect(events.first['albumId'], 'abc123album');
      expect(events.first.containsKey('trackId'), isFalse);
      expect(events.first['quality'], 27);
      expect(events.first['format'], 'FLAC');
      expect(events.first['country'], 'FR');
      expect(RegExp(r'^[0-9a-f-]{36}$').hasMatch(events.first['attemptId'] as String), isTrue);
      final last = events.last;
      expect(last['action'], 'complete');
      expect(last['fileName'], 'The Testers - Test Album (Deluxe)');
      expect(last['fileSize'], greaterThan(100000));
      final seqs = events.map((e) => e['sequence'] as int).toList();
      expect(seqs, orderedEquals([...seqs]..sort()));
      expect(events.map((e) => e['attemptId']).toSet(), hasLength(1));
      expect(stub.badClientRequests, isEmpty);
      expect(stub.lyricsRequests, hasLength(4));
    });

    test('hi-res quality 6 / MP3 quality 5 pick the right container', () async {
      settings = settings.copyWith(quality: 5);
      final album = await api.album('abc123album');
      manager.enqueueTrack(album.tracks.first);
      await manager.waitForIdle();
      expect(files('.mp3'), hasLength(1));
      expect(files('.flac'), isEmpty);
      final path = '${out.path}/${files('.mp3').single}';
      final t = await _tags(path);
      expect(t['title'], 'Café: Intro');
      expect(t['album'], 'Test Album (Deluxe)');
      expect(stub.trackingEvents.first['format'], 'MP3');
      expect(stub.trackingEvents.first['bitrate'], 320);
      expect(stub.trackingEvents.first['trackId'], '9101');
    });
  });

  group('resilience', () {
    test('resumes an interrupted transfer with a Range request and ends bit-exact', () async {
      stub.dropAfterBytes = 40000;
      final album = await api.album('abc123album');
      final task = manager.enqueueTrack(album.tracks.first);
      await manager.waitForIdle();
      expect(task.failed, 0, reason: task.jobs.single.error);
      final ranges = stub.audioRequests.map((r) => r.range).toList();
      expect(ranges.first, isNull);
      expect(ranges.length, greaterThanOrEqualTo(2));
      expect(ranges[1], matches(RegExp(r'^bytes=[1-9]\d*-$')));
      final path = '${out.path}/${files('.flac').single}';
      expect(await _audioMd5(path), flacMd5);
    });

    test('expired signed URL (403) triggers a fresh ticket and succeeds', () async {
      stub.expireFirstAudioRequest = true;
      final album = await api.album('abc123album');
      final task = manager.enqueueTrack(album.tracks.first);
      await manager.waitForIdle();
      expect(task.failed, 0, reason: task.jobs.single.error);
      expect(stub.streamRequests, hasLength(2));
      expect(files('.flac'), hasLength(1));
    });

    test('short rate limit on the stream ticket is waited out', () async {
      stub.ticketRateLimitHits = 1;
      stub.ticketRetryAfter = 1;
      final album = await api.album('abc123album');
      final task = manager.enqueueTrack(album.tracks.first);
      await manager.waitForIdle();
      expect(task.failed, 0, reason: task.jobs.single.error);
      expect(stub.streamRequests, hasLength(2));
    });

    test('long rate limit fails fast with a readable message', () async {
      stub.ticketRateLimitHits = 5;
      stub.ticketRetryAfter = 600;
      final album = await api.album('abc123album');
      final task = manager.enqueueTrack(album.tracks.first);
      await manager.waitForIdle();
      expect(task.jobs.single.status, JobStatus.failed);
      expect(task.jobs.single.error, contains('10 min'));
      expect(stub.audioRequests, isEmpty);
    });

    test('admission refused by the backend: nothing is downloaded', () async {
      stub.denyAdmission = true;
      final album = await api.album('abc123album');
      final task = manager.enqueueAlbum(album);
      await manager.waitForIdle();
      expect(task.failed, 4);
      expect(task.jobs.first.error, contains('rate limit'));
      expect(stub.streamRequests, isEmpty);
      expect(stub.audioRequests, isEmpty);
      expect(files('.flac'), isEmpty);
    });

    test('cancel stops a running transfer and tells the backend', () async {
      stub.slowAudio = true;
      final album = await api.album('abc123album');
      final task = manager.enqueueAlbum(album);
      // wait until bytes are flowing
      final deadline = DateTime.now().add(const Duration(seconds: 20));
      while (task.jobs.every((j) => j.received == 0) && DateTime.now().isBefore(deadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 50));
      }
      manager.cancelTask(task);
      await manager.waitForIdle();
      expect(task.jobs.every((j) => j.status == JobStatus.cancelled), isTrue);
      expect(files('.flac'), isEmpty);
      await Future<void>.delayed(const Duration(milliseconds: 300));
      expect(stub.trackingEvents.map((e) => e['action']), contains('cancel'));
    });
  });

  group('existing files', () {
    test('skip: second run costs no stream quota and no admission', () async {
      final album = await api.album('abc123album');
      manager.enqueueTrack(album.tracks.first);
      await manager.waitForIdle();
      final streams = stub.streamRequests.length;
      final events = stub.trackingEvents.length;

      final again = manager.enqueueTrack(album.tracks.first);
      await manager.waitForIdle();
      expect(again.jobs.single.status, JobStatus.skipped);
      expect(stub.streamRequests.length, streams);
      expect(stub.trackingEvents.length, events);
      expect(files('.flac'), hasLength(1));
    });

    test('keep both writes "name (2)"; overwrite replaces', () async {
      final album = await api.album('abc123album');
      manager.enqueueTrack(album.tracks.first);
      await manager.waitForIdle();

      settings = settings.copyWith(onExisting: OnExisting.keepBoth);
      manager.enqueueTrack(album.tracks.first);
      await manager.waitForIdle();
      expect(files('.flac').where((f) => f.contains('(2).flac')), hasLength(1));

      settings = settings.copyWith(onExisting: OnExisting.overwrite);
      final before = stub.streamRequests.length;
      manager.enqueueTrack(album.tracks.first);
      await manager.waitForIdle();
      expect(stub.streamRequests.length, before + 1);
      expect(files('.flac'), hasLength(2));
    });
  });

  group('other sources', () {
    test('Tidal tracks come from /tidal/download and are re-tagged', () async {
      final json = StubServer.albumFixture(stub.base, id: '555001', discs: 1);
      json['_source'] = 'tidal';
      for (final t in (json['tracks'] as Map)['items'] as List) {
        (t as Map)['_source'] = 'tidal';
      }
      final album = Album.fromJson(json);
      final task = manager.enqueueAlbum(album.copyWith(tracks: [for (final t in album.tracks) t.withAlbum(album)]));
      await manager.waitForIdle();
      expect(task.failed, 0, reason: task.jobs.map((j) => j.error).toString());
      expect(stub.tidalRequests, hasLength(2));
      expect(stub.streamRequests, isEmpty, reason: 'Tidal never uses the Qobuz stream route');
      final path = '${out.path}/${files('.flac').first}';
      expect((await _tags(path))['album'], 'Test Album (Deluxe)');
      expect(await _audioMd5(path), flacMd5);
    });

    test('playlist: tracks from different albums are tracked and filed individually', () async {
      final pl = await api.playlist('42');
      final task = manager.enqueuePlaylist(pl.name, pl.tracks);
      await manager.waitForIdle();
      expect(task.failed, 0, reason: task.jobs.map((j) => j.error).toString());
      expect(files('.flac'), [
        'music/Other Band/Other Album (2017)/02 - Song 2 (Live).flac',
        'music/The Testers/Source Album (2018)/01 - Café - Intro.flac',
      ]);
      final starts = stub.trackingEvents.where((e) => e['action'] == 'start').toList();
      expect(starts, hasLength(2));
      expect(starts.map((e) => e['albumId']).toSet(), {'plalbum1', 'plalbum2'});
      expect(starts.every((e) => e['tracksCount'] == 1 && e['trackId'] != null), isTrue);
    });
  });

  test('settings round-trip defaults', () {
    const s = AppSettings();
    expect(s.quality, 27);
    expect(s.copyWith(quality: 6).quality, 6);
    expect(s.effectiveDownloadDir, isNotEmpty);
  });
}
