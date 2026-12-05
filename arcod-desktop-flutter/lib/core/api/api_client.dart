import 'package:dio/dio.dart';

import '../config.dart';
import 'models.dart';

/// Normalised API failure. [code] mirrors the backend's `code` field when present.
class ApiException implements Exception {
  ApiException({required this.status, required this.code, required this.message, this.retryAfterSeconds});

  final int status;
  final String code;
  final String message;
  final int? retryAfterSeconds;

  bool get isAuth => status == 401 || code == 'AUTH_REQUIRED';
  bool get isRateLimited => status == 429;
  bool get isOutdated => status == 426 || code == 'CLIENT_OUTDATED';
  bool get isDisabled => code == 'DESKTOP_DISABLED';
  bool get isNetwork => status == 0;

  @override
  String toString() => 'ApiException($status, $code): $message';
}

class DesktopPolicy {
  const DesktopPolicy({required this.enabled, required this.minVersion, required this.message, required this.tidal});
  final bool enabled;
  final String minVersion;
  final String message;
  final bool tidal;
}

class StreamTicket {
  const StreamTicket({required this.url, required this.mimeType, required this.quality});
  final String url;
  final String mimeType;
  final int quality;

  bool get isFlac => mimeType.contains('flac');
}

class LyricsResult {
  const LyricsResult({required this.text, required this.synced, required this.source});
  final String text;
  final bool synced;
  final String source;
}

typedef TokenProvider = Future<String?> Function({bool forceRefresh});

/// Thin typed client over `/v2/desktop/*`. Every request carries the user's JWT, the client
/// version header and a plain User-Agent (the backend rejects bot-like user agents).
class ArcodApi {
  ArcodApi({
    required this.tokenProvider,
    required this.country,
    Dio? dio,
    String? baseUrl,
  }) : dio = dio ?? Dio() {
    this.dio.options
      ..baseUrl = baseUrl ?? kApiBase
      ..connectTimeout = const Duration(seconds: 15)
      ..receiveTimeout = const Duration(seconds: 30)
      ..headers = {
        'User-Agent': kUserAgent,
        'X-Arcod-Client': kClientHeader,
        'Accept': 'application/json',
      };
  }

  final Dio dio;
  final TokenProvider tokenProvider;

  /// Two-letter catalogue country sent as `Token-Country`.
  final String Function() country;

  // ───────────────────────── plumbing ─────────────────────────

  Future<Response<dynamic>> _send(
    String method,
    String path, {
    Map<String, dynamic>? query,
    Object? body,
    bool auth = true,
    Duration? timeout,
    ResponseType? responseType,
    CancelToken? cancelToken,
    void Function(int, int)? onReceiveProgress,
  }) async {
    for (var attempt = 0; attempt < 2; attempt++) {
      final headers = <String, dynamic>{};
      if (auth) {
        final token = await tokenProvider(forceRefresh: attempt == 1);
        if (token == null || token.isEmpty) {
          throw ApiException(status: 401, code: 'AUTH_REQUIRED', message: 'Please sign in.');
        }
        headers['Authorization'] = 'Bearer $token';
        final c = country();
        if (c.isNotEmpty) headers['Token-Country'] = c;
      }
      try {
        return await dio.request<dynamic>(
          path,
          queryParameters: query,
          data: body,
          cancelToken: cancelToken,
          onReceiveProgress: onReceiveProgress,
          options: Options(
            method: method,
            headers: headers,
            receiveTimeout: timeout,
            responseType: responseType,
          ),
        );
      } on DioException catch (e) {
        final err = _toApiException(e);
        // A stale token is the only 401 worth retrying, and only once.
        if (err.status == 401 && attempt == 0 && auth) continue;
        throw err;
      }
    }
    throw ApiException(status: 401, code: 'AUTH_REQUIRED', message: 'Please sign in again.');
  }

  ApiException _toApiException(DioException e) {
    if (e.type == DioExceptionType.cancel) {
      return ApiException(status: -1, code: 'CANCELLED', message: 'Cancelled');
    }
    final res = e.response;
    if (res == null) {
      final timedOut = e.type == DioExceptionType.connectionTimeout ||
          e.type == DioExceptionType.receiveTimeout ||
          e.type == DioExceptionType.sendTimeout;
      return ApiException(
        status: 0,
        code: timedOut ? 'TIMEOUT' : 'NETWORK',
        message: timedOut ? 'The server took too long to answer.' : 'Could not reach Arcod. Check your connection.',
      );
    }
    var code = '';
    var message = '';
    final data = res.data;
    if (data is Map) {
      code = (data['code'] ?? '').toString();
      message = (data['message'] ?? data['error'] ?? '').toString();
    }
    final retry = int.tryParse(res.headers.value('retry-after') ?? '') ??
        (data is Map ? int.tryParse((data['retryAfterSeconds'] ?? '').toString()) : null);
    if (message.isEmpty) {
      message = switch (res.statusCode) {
        401 => 'Please sign in again.',
        403 => 'Access denied.',
        404 => 'Not found.',
        426 => 'Please update Arcod Desktop.',
        429 => 'Too many requests. Please slow down.',
        503 => 'Arcod Desktop is temporarily unavailable.',
        _ => 'Request failed (${res.statusCode}).',
      };
    }
    return ApiException(status: res.statusCode ?? 0, code: code, message: message, retryAfterSeconds: retry);
  }

  Map<String, dynamic> _data(Response<dynamic> res) {
    final body = res.data;
    if (body is! Map) throw ApiException(status: res.statusCode ?? 0, code: 'BAD_RESPONSE', message: 'Unexpected server response.');
    final data = body['data'];
    if (data is Map) return data.cast<String, dynamic>();
    return body.cast<String, dynamic>();
  }

  static String sourceParam(MusicSource s) => s == MusicSource.tidal ? 'tidal' : 'qobuz';

  // ───────────────────────── endpoints ─────────────────────────

  Future<DesktopPolicy> policy() async {
    final res = await _send('GET', '/v2/desktop/policy', auth: false, timeout: const Duration(seconds: 10));
    final b = (res.data as Map).cast<String, dynamic>();
    return DesktopPolicy(
      enabled: b['enabled'] == true,
      minVersion: (b['minVersion'] ?? '0.0.0').toString(),
      message: (b['message'] ?? '').toString(),
      tidal: b['tidal'] == true,
    );
  }

  Future<SearchResults> search(String query, {MusicSource source = MusicSource.qobuz, int offset = 0, int limit = 30, CancelToken? cancel}) async {
    final res = await _send('GET', '/v2/desktop/search',
        query: {'q': query, 'offset': offset, 'limit': limit, 'source': sourceParam(source)}, cancelToken: cancel);
    return SearchResults.fromJson(_data(res));
  }

  Future<Album> album(String id, {MusicSource source = MusicSource.qobuz, String? title, String? artist}) async {
    final res = await _send('GET', '/v2/desktop/albums/${Uri.encodeComponent(id)}', query: {
      'source': sourceParam(source),
      'title': ?title,
      'artist': ?artist,
    });
    final album = Album.fromJson(_data(res));
    // Tracks fetched through an album inherit its metadata for tagging.
    return album.copyWith(tracks: [for (final t in album.tracks) t.withAlbum(album)]);
  }

  Future<Track> track(String id, {MusicSource source = MusicSource.qobuz}) async {
    final res = await _send('GET', '/v2/desktop/tracks/${Uri.encodeComponent(id)}', query: {'source': sourceParam(source)});
    return Track.fromJson(_data(res));
  }

  Future<Artist> artist(String id, {MusicSource source = MusicSource.qobuz}) async {
    final res = await _send('GET', '/v2/desktop/artists/${Uri.encodeComponent(id)}', query: {'source': sourceParam(source)});
    final data = _data(res);
    final inner = data['artist'];
    return Artist.fromJson(inner is Map ? inner.cast<String, dynamic>() : data);
  }

  Future<Page<Album>> artistReleases(
    String artistId, {
    String type = 'album',
    int offset = 0,
    int limit = 24,
    MusicSource source = MusicSource.qobuz,
    String fallbackArtist = '',
  }) async {
    final res = await _send('GET', '/v2/desktop/artists/${Uri.encodeComponent(artistId)}/releases', query: {
      'release_type': type,
      'offset': offset,
      'limit': limit,
      'source': sourceParam(source),
    });
    final data = _data(res);
    final items = <Album>[];
    for (final item in (data['items'] as List? ?? const [])) {
      if (item is Map) {
        try {
          items.add(Album.fromJson(item.cast<String, dynamic>(), fallbackArtist: fallbackArtist));
        } catch (_) {/* skip malformed */}
      }
    }
    final hasMore = data['has_more'] == true;
    // Backend gives has_more, not total: fake a total so Page.hasMore works.
    return Page<Album>(items: items, offset: offset, total: hasMore ? offset + items.length + 1 : offset + items.length);
  }

  Future<Playlist> playlist(String id) async {
    final res = await _send('GET', '/v2/desktop/playlists/${Uri.encodeComponent(id)}');
    return Playlist.fromJson(_data(res));
  }

  /// Resolve an audio URL for a Qobuz track. The URL points at Arcod's egress (relay or
  /// /v2/stream/play); it is fetched WITHOUT credentials.
  Future<StreamTicket> streamTicket(String trackId, int quality) async {
    final res = await _send('GET', '/v2/desktop/stream/${Uri.encodeComponent(trackId)}', query: {'quality': quality, 'country': country()});
    final b = (res.data as Map).cast<String, dynamic>();
    final url = (b['url'] ?? '').toString();
    if (url.isEmpty) throw ApiException(status: 502, code: 'NO_STREAM', message: 'No audio URL returned for this track.');
    return StreamTicket(url: url, mimeType: (b['mimeType'] ?? 'audio/flac').toString(), quality: quality);
  }

  /// Tidal: the backend fetches, remuxes and tags the file; we stream the finished FLAC to disk.
  Future<Response<ResponseBody>> tidalDownload(String trackId, int quality, {CancelToken? cancel}) async {
    for (var attempt = 0; attempt < 2; attempt++) {
      final token = await tokenProvider(forceRefresh: attempt == 1);
      if (token == null || token.isEmpty) throw ApiException(status: 401, code: 'AUTH_REQUIRED', message: 'Please sign in.');
      try {
        return await dio.get<ResponseBody>(
          '/v2/desktop/tidal/download/${Uri.encodeComponent(trackId)}',
          queryParameters: {'quality': quality, 'country': country()},
          cancelToken: cancel,
          options: Options(
            responseType: ResponseType.stream,
            receiveTimeout: const Duration(minutes: 4),
            headers: {'Authorization': 'Bearer $token', 'Token-Country': country()},
          ),
        );
      } on DioException catch (e) {
        final err = _toApiException(e);
        if (err.status == 401 && attempt == 0) continue;
        throw err;
      }
    }
    throw ApiException(status: 401, code: 'AUTH_REQUIRED', message: 'Please sign in again.');
  }

  Future<LyricsResult?> lyrics({required String title, required String artist, String album = '', int duration = 0}) async {
    try {
      final res = await _send('POST', '/v2/desktop/lyrics',
          body: {'title': _cleanForSearch(title), 'artist': _cleanForSearch(artist), 'album': _cleanForSearch(album), 'duration': duration},
          timeout: const Duration(seconds: 20));
      final b = res.data;
      if (b is Map && b['lyrics'] is String && (b['lyrics'] as String).trim().isNotEmpty && b['error'] == null) {
        return LyricsResult(text: b['lyrics'] as String, synced: b['synced'] == true, source: (b['source'] ?? '').toString());
      }
    } on ApiException {
      // Lyrics are best-effort: a lyrics outage must never fail a download.
    }
    return null;
  }

  /// Local-download admission/progress tracking (same protocol as the web app).
  /// Returns the HTTP status; 4xx other than 429-on-progress mean "stop".
  Future<int> reportLocalDownload(Map<String, dynamic> payload) async {
    try {
      final res = await _send('POST', '/v2/desktop/downloads/local', body: payload, timeout: const Duration(seconds: 8));
      return res.statusCode ?? 200;
    } on ApiException catch (e) {
      if (e.status == 0) return 0; // offline: tracking is best-effort
      rethrow;
    }
  }

  static String _cleanForSearch(String text) => text
      .replaceAll(RegExp(r'\s*\(feat\..*?\)', caseSensitive: false), '')
      .replaceAll(RegExp(r'\s*\[.*?\]'), '')
      .replaceAll(RegExp(r'\s*-\s*Remaster(ed)?.*$', caseSensitive: false), '')
      .replaceAll(RegExp(r'\s*-\s*\d{4}\s*(Remaster)?.*$', caseSensitive: false), '')
      .replaceAll(RegExp(r'\s*\(Deluxe.*?\)', caseSensitive: false), '')
      .replaceAll(RegExp(r'\s*\(Bonus.*?\)', caseSensitive: false), '')
      .trim();
}
