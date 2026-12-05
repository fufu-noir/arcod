import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

/// Local stand-in for the Arcod backend (`/v2/desktop/*`) plus the audio/cover hosts.
/// It enforces the same client contract as the real guard: Bearer token, `X-Arcod-Client`
/// header and a non-bot User-Agent. NO request ever leaves the machine.
class StubServer {
  StubServer._(this._server, this.audio, this.cover);

  final HttpServer _server;

  /// Raw audio bytes served for every track, keyed by container ('flac' | 'mp3').
  final Map<String, Uint8List> audio;

  /// JPEG served for every /cover/* request.
  final Uint8List cover;

  String get base => 'http://127.0.0.1:${_server.port}';

  // Behaviour switches used by tests.
  int dropAfterBytes = -1; // abort the first audio response after N bytes (resume test)
  bool expireFirstAudioRequest = false; // 403 on the first audio hit (expired signed URL)
  bool denyAdmission = false; // /downloads/local start -> 429
  int ticketRateLimitHits = 0; // return 429 this many times from /stream
  int ticketRetryAfter = 1; // Retry-After seconds sent with those 429s
  bool slowAudio = false; // trickle bytes so a test can cancel mid-flight

  // Recorded traffic.
  final List<Map<String, dynamic>> trackingEvents = [];
  final List<String> streamRequests = [];
  final List<({String path, String? range})> audioRequests = [];
  final List<String> tidalRequests = [];
  final List<String> lyricsRequests = [];
  final List<String> badClientRequests = [];
  String? lastSearchQuery;

  /// Optional hooks used by the dev stub (tool/dev_stub.dart) for richer data.
  Map<String, dynamic>? searchOverride;
  Map<String, dynamic> Function(String id)? albumOverride;
  Uint8List Function(String path)? coverBuilder;

  static Future<StubServer> start({required Uint8List flac, required Uint8List mp3, required Uint8List cover}) =>
      startOn(0, flac: flac, mp3: mp3, cover: cover);

  static Future<StubServer> startOn(int port, {required Uint8List flac, required Uint8List mp3, required Uint8List cover}) async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, port);
    final stub = StubServer._(server, {'flac': flac, 'mp3': mp3}, cover);
    server.listen(stub._handle);
    return stub;
  }

  Future<void> close() => _server.close(force: true);

  static const _token = 'test-token';

  Future<void> _handle(HttpRequest req) async {
    try {
      final path = req.uri.path;
      if (path.startsWith('/v2/desktop/') && path != '/v2/desktop/policy') {
        final auth = req.headers.value('authorization');
        final client = req.headers.value('x-arcod-client') ?? '';
        final ua = req.headers.value('user-agent') ?? '';
        if (!RegExp(r'^desktop/\d+\.\d+\.\d+$').hasMatch(client) || !ua.startsWith('ArcodDesktop/')) {
          badClientRequests.add('$path client=$client ua=$ua');
          return await _json(req, 400, {'error': 'Missing or invalid X-Arcod-Client header.', 'code': 'DESKTOP_CLIENT_REQUIRED'});
        }
        if (auth != 'Bearer $_token') {
          return await _json(req, 401, {'error': 'Authentication required', 'code': 'AUTH_REQUIRED'});
        }
      }
      if (path == '/v2/desktop/policy') {
        return await _json(req, 200, {'success': true, 'enabled': true, 'minVersion': '0.1.0', 'message': '', 'tidal': true});
      }
      if (path == '/v2/desktop/search') {
        lastSearchQuery = req.uri.queryParameters['q'];
        return await _json(req, 200, {'success': true, 'source': 'qobuz', 'data': searchOverride ?? searchFixture});
      }
      if (path.startsWith('/v2/desktop/albums/')) {
        final id = path.split('/').last;
        if (id == 'missing') return await _json(req, 404, {'success': false, 'error': 'Album not found'});
        return await _json(req, 200, {'success': true, 'source': 'qobuz', 'data': albumOverride?.call(id) ?? albumFixture(base, id: id)});
      }
      if (path == '/v2/desktop/artists/77') {
        return await _json(req, 200, {'success': true, 'data': {'artist': {'id': 77, 'name': {'display': 'The Testers'}, 'biography': {'content': 'Bio text'}, 'images': {'portrait': {'hash': 'abc123', 'format': 'jpg'}}}}});
      }
      if (path == '/v2/desktop/artists/77/releases') {
        return await _json(req, 200, {'success': true, 'data': {'has_more': false, 'items': [releaseListItem(base)]}});
      }
      if (path.startsWith('/v2/desktop/playlists/')) {
        return await _json(req, 200, {'success': true, 'data': playlistFixture(base)});
      }
      if (path.startsWith('/v2/desktop/stream/')) {
        final id = path.split('/').last;
        streamRequests.add(id);
        if (ticketRateLimitHits > 0) {
          ticketRateLimitHits--;
          req.response.headers.set('Retry-After', '$ticketRetryAfter');
          return await _json(req, 429, {'error': 'Too many requests'});
        }
        final q = int.tryParse(req.uri.queryParameters['quality'] ?? '') ?? 27;
        final ext = q == 5 ? 'mp3' : 'flac';
        return await _json(req, 200, {'url': '$base/audio/$id.$ext?sig=${streamRequests.length}', 'mimeType': ext == 'mp3' ? 'audio/mpeg' : 'audio/flac', 'quality': q, 'trackId': id});
      }
      if (path.startsWith('/audio/')) return await _audio(req);
      if (path.startsWith('/v2/desktop/tidal/download/')) {
        tidalRequests.add(path.split('/').last);
        req.response.headers.contentType = ContentType('audio', 'flac');
        req.response.headers.contentLength = audio['flac']!.length;
        req.response.add(audio['flac']!);
        return await req.response.close();
      }
      if (path == '/v2/desktop/lyrics') {
        final body = jsonDecode(await utf8.decoder.bind(req).join()) as Map<String, dynamic>;
        lyricsRequests.add('${body['artist']} - ${body['title']}');
        return await _json(req, 200, {'lyrics': '[00:01.00]Hello é\n[00:02.00]World', 'synced': true, 'source': 'stub'});
      }
      if (path == '/v2/desktop/downloads/local') {
        final body = jsonDecode(await utf8.decoder.bind(req).join()) as Map<String, dynamic>;
        trackingEvents.add(body);
        if (body['action'] == 'start' && denyAdmission) {
          req.response.headers.set('Retry-After', '120');
          return await _json(req, 429, {'error': 'Download rate limit reached', 'code': 'USER_RATE_LIMITED'});
        }
        final status = switch (body['action']) { 'complete' => 'completed', 'fail' => 'failed', 'cancel' => 'cancelled', _ => 'downloading' };
        return await _json(req, body['action'] == 'start' ? 201 : 200, {'success': true, 'id': body['attemptId'], 'status': status, 'progress': 0});
      }
      if (path.startsWith('/cover/')) {
        req.response.headers.contentType = ContentType('image', 'jpeg');
        req.response.add(coverBuilder?.call(path) ?? cover);
        return await req.response.close();
      }
      await _json(req, 404, {'error': 'not found: $path'});
    } catch (e, st) {
      stderr.writeln('StubServer error: $e\n$st');
      try {
        await _json(req, 500, {'error': '$e'});
      } catch (_) {}
    }
  }

  var _audioHits = 0;

  /// Forget per-test counters ("first audio request" behaviours restart).
  void resetCounters() => _audioHits = 0;

  Future<void> _audio(HttpRequest req) async {
    _audioHits++;
    final range = req.headers.value('range');
    audioRequests.add((path: req.uri.path, range: range));
    if (expireFirstAudioRequest && _audioHits == 1) {
      req.response.statusCode = 403;
      return req.response.close();
    }
    final ext = req.uri.path.endsWith('.mp3') ? 'mp3' : 'flac';
    final data = audio[ext]!;
    var start = 0;
    if (range != null) {
      final m = RegExp(r'bytes=(\d+)-').firstMatch(range);
      if (m != null) start = int.parse(m.group(1)!);
    }
    final res = req.response;
    res.headers.contentType = ContentType('audio', ext == 'mp3' ? 'mpeg' : 'flac');
    res.headers.set('Accept-Ranges', 'bytes');
    if (start > 0) {
      res.statusCode = 206;
      res.headers.set('Content-Range', 'bytes $start-${data.length - 1}/${data.length}');
    }
    final body = Uint8List.sublistView(data, start);
    res.headers.contentLength = body.length;

    if (dropAfterBytes >= 0 && _audioHits == 1) {
      // Send the real headers (full Content-Length) but only part of the body, then cut the TCP
      // connection: the client sees a truncated transfer.
      final socket = await res.detachSocket();
      socket.add(Uint8List.sublistView(body, 0, dropAfterBytes.clamp(0, body.length - 1)));
      await socket.flush();
      socket.destroy();
      return;
    }
    if (slowAudio) {
      const step = 4096;
      for (var i = 0; i < body.length; i += step) {
        res.add(Uint8List.sublistView(body, i, (i + step).clamp(0, body.length)));
        await res.flush();
        await Future<void>.delayed(const Duration(milliseconds: 40));
      }
      return res.close();
    }
    res.add(body);
    await res.close();
  }

  Future<void> _json(HttpRequest req, int status, Object body) async {
    req.response.statusCode = status;
    req.response.headers.contentType = ContentType.json;
    req.response.write(jsonEncode(body));
    await req.response.close();
  }

  // ───────────────────────── fixtures (Qobuz-shaped JSON) ─────────────────────────

  static Map<String, dynamic> trackJson(String base, int n, {int disc = 1, String? album, String artist = 'The Testers'}) => {
        'id': 9000 + n + disc * 100,
        'title': n == 1 ? 'Café: Intro' : 'Song $n',
        'version': n == 2 ? 'Live' : null,
        'track_number': n,
        'media_number': disc,
        'duration': 180 + n,
        'isrc': 'FRTST000000$n',
        'copyright': '© 2020 Test Records',
        'maximum_bit_depth': 24,
        'maximum_sampling_rate': 96,
        'hires': true,
        'streamable': true,
        'parental_warning': false,
        'performer': {'id': 77, 'name': artist},
        'composer': {'id': 1, 'name': 'Comp Poser'},
      };

  static Map<String, dynamic> albumFixture(String base, {String id = 'abc123album', int discs = 2}) {
    final tracks = <Map<String, dynamic>>[];
    for (var d = 1; d <= discs; d++) {
      for (var n = 1; n <= 2; n++) {
        tracks.add(trackJson(base, n, disc: d));
      }
    }
    return {
      'id': id,
      'title': 'Test Album',
      'version': 'Deluxe',
      'artist': {'id': 77, 'name': 'The Testers'},
      'artists': [
        {'id': 77, 'name': 'The Testers', 'roles': ['main-artist']},
      ],
      'image': {'small': '$base/cover/s.jpg', 'thumbnail': '$base/cover/t.jpg', 'large': '$base/cover/abc_600.jpg'},
      'release_date_original': '2020-03-15',
      'tracks_count': tracks.length,
      'media_count': discs,
      'maximum_bit_depth': 24,
      'maximum_sampling_rate': 96,
      'hires': true,
      'streamable': true,
      'label': {'id': 1, 'name': 'Test Records'},
      'genre': {'id': 1, 'name': 'Electronic'},
      'upc': '0123456789012',
      'tracks': {'offset': 0, 'limit': tracks.length, 'total': tracks.length, 'items': tracks},
    };
  }

  static Map<String, dynamic> releaseListItem(String base) => {
        'id': 'rel1',
        'title': 'Release One',
        'artist': {'id': 77, 'name': {'display': 'The Testers'}},
        'image': {'small': '$base/cover/s.jpg', 'large': '$base/cover/rel1_600.jpg'},
        'audio_info': {'maximum_bit_depth': 24, 'maximum_sampling_rate': 96},
        'rights': {'streamable': true},
        'dates': {'original': '2019-01-01', 'stream': '2019-01-01'},
        'tracks_count': 10,
      };

  static Map<String, dynamic> get searchFixture => {
        'query': 'test',
        'albums': {
          'limit': 50,
          'offset': 0,
          'total': 120,
          'items': [
            {
              'id': 'a1',
              'title': 'Alpha',
              'artist': {'id': 1, 'name': 'Artist A'},
              'image': {'small': 's', 'large': 'l'},
              'release_date_original': '2001-02-03',
              'tracks_count': 9,
              'maximum_bit_depth': 16,
              'maximum_sampling_rate': 44.1,
              'parental_warning': true,
              'streamable': true,
            },
            {'id': 'broken-item-without-fields'},
          ],
        },
        'tracks': {
          'limit': 50,
          'offset': 0,
          'total': 1,
          'items': [
            {
              'id': 555,
              'title': 'Beta',
              'track_number': 4,
              'duration': 200,
              'performer': {'id': 2, 'name': 'Artist B'},
              'album': {'id': 'a2', 'title': 'Beta Album', 'artist': {'id': 2, 'name': 'Artist B'}, 'image': {'small': 's2', 'large': 'l2'}},
              'streamable': true,
            },
          ],
        },
        'artists': {
          'limit': 50,
          'offset': 0,
          'total': 1,
          'items': [
            {'id': 9, 'name': 'Artist C', 'albums_count': 7, 'image': null},
          ],
        },
      };

  static Map<String, dynamic> playlistFixture(String base) => {
        'id': 42,
        'name': 'My Playlist',
        'owner': {'name': 'someone'},
        'images300': ['$base/cover/pl.jpg'],
        'tracks': {
          'items': [
            {
              ...trackJson(base, 1),
              'album': {
                'id': 'plalbum1',
                'title': 'Source Album',
                'artist': {'id': 77, 'name': 'The Testers'},
                'image': {'small': '$base/cover/s.jpg', 'large': '$base/cover/abc_600.jpg'},
                'release_date_original': '2018-05-05',
              },
            },
            {
              ...trackJson(base, 2),
              'album': {
                'id': 'plalbum2',
                'title': 'Other Album',
                'artist': {'id': 78, 'name': 'Other Band'},
                'image': {'small': '$base/cover/s.jpg', 'large': '$base/cover/abc_600.jpg'},
                'release_date_original': '2017-01-01',
              },
            },
          ],
        },
      };
}
