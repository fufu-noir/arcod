import 'dart:async';

import 'package:uuid/uuid.dart';

import '../api/api_client.dart';

/// Reports one download attempt to the backend using the same protocol as the website's local
/// mode (`start` → `progress`/`heartbeat` → `complete`/`fail`/`cancel`). `start` is the server's
/// admission control: if it refuses (rate limit, blocked account) the download must not proceed.
class LocalTracker {
  LocalTracker(this._api, this.metadata, {DateTime Function()? now}) : _now = now ?? DateTime.now;

  final ArcodApi _api;
  final Map<String, dynamic> metadata;
  final DateTime Function() _now;
  final String attemptId = const Uuid().v4();

  int _sequence = 0;
  bool _started = false;
  bool _denied = false;
  bool _finished = false;
  int _lastProgress = -1;
  int _highest = 0;
  DateTime _lastProgressAt = DateTime.fromMillisecondsSinceEpoch(0);
  Timer? _heartbeat;
  Future<void> _chain = Future.value();

  bool get denied => _denied;

  Future<T> _enqueue<T>(Future<T> Function() op) {
    final result = _chain.then((_) => op());
    _chain = result.then((_) {}, onError: (_) {});
    return result;
  }

  /// Returns normally when the download may proceed. Throws [ApiException] when the server
  /// refuses admission (its message is user-presentable).
  Future<void> start() => _enqueue(() async {
        if (_started) return;
        try {
          await _api.reportLocalDownload({...metadata, 'action': 'start', 'attemptId': attemptId, 'sequence': 0});
          _started = true;
          _heartbeat = Timer.periodic(const Duration(seconds: 30), (_) => _sendHeartbeat());
        } on ApiException catch (e) {
          if (e.status == 0 || e.status >= 500) return; // tracking is best-effort when the server is unreachable
          _denied = true;
          rethrow;
        }
      });

  Future<void> _event(String action, [Map<String, dynamic> extra = const {}]) async {
    if (!_started || _denied || _finished) return;
    try {
      await _api.reportLocalDownload({'action': action, 'attemptId': attemptId, 'sequence': ++_sequence, ...extra});
    } on ApiException catch (e) {
      // Throttled (429) or transient: ignore. A hard rejection means the server dropped the attempt.
      if (const [400, 401, 403, 404, 409].contains(e.status)) _denied = true;
    }
  }

  void _sendHeartbeat() {
    if (_finished) return;
    unawaited(_enqueue(() => _event('heartbeat')));
  }

  /// [percent] 0..100. Throttled to one event per 3 s and only when it increases.
  void progress(double percent) {
    if (!_started || _finished || _denied || !percent.isFinite) return;
    final p = percent.clamp(0, 99).floor();
    _highest = p > _highest ? p : _highest;
    final now = _now();
    if (_highest == _lastProgress || now.difference(_lastProgressAt) < const Duration(seconds: 3)) return;
    _lastProgress = _highest;
    _lastProgressAt = now;
    final value = _highest;
    unawaited(_enqueue(() => _event('progress', {'progress': value})));
  }

  Future<void> complete({required String fileName, required int fileSize}) => _finish('complete', {
        'fileName': fileName.length > 300 ? fileName.substring(0, 300) : fileName,
        'fileSize': fileSize,
      });

  Future<void> fail({bool network = false}) =>
      _finish('fail', {'errorCode': network ? 'LOCAL_NETWORK_ERROR' : 'LOCAL_DOWNLOAD_FAILED'});

  Future<void> cancel() => _finish('cancel', const {});

  Future<void> _finish(String action, Map<String, dynamic> extra) => _enqueue(() async {
        if (_finished) return;
        _heartbeat?.cancel();
        await _event(action, extra);
        _finished = true;
      });

  void dispose() {
    _heartbeat?.cancel();
    _finished = true;
  }
}
