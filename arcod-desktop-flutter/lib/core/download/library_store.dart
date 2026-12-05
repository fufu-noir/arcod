import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';

class LibraryEntry {
  LibraryEntry({
    required this.trackKey,
    required this.path,
    required this.albumId,
    required this.title,
    required this.artist,
    required this.album,
    required this.format,
    required this.quality,
    required this.at,
    this.size = 0,
  });

  final String trackKey; // "qobuz:123"
  final String path;
  final String albumId;
  final String title;
  final String artist;
  final String album;
  final String format;
  final int quality;
  final DateTime at;
  final int size;

  Map<String, dynamic> toJson() => {
        'k': trackKey,
        'p': path,
        'a': albumId,
        't': title,
        'r': artist,
        'l': album,
        'f': format,
        'q': quality,
        'd': at.millisecondsSinceEpoch,
        's': size,
      };

  factory LibraryEntry.fromJson(Map<String, dynamic> j) => LibraryEntry(
        trackKey: j['k'] as String,
        path: j['p'] as String,
        albumId: (j['a'] ?? '') as String,
        title: (j['t'] ?? '') as String,
        artist: (j['r'] ?? '') as String,
        album: (j['l'] ?? '') as String,
        format: (j['f'] ?? '') as String,
        quality: (j['q'] ?? 0) as int,
        at: DateTime.fromMillisecondsSinceEpoch((j['d'] ?? 0) as int),
        size: (j['s'] ?? 0) as int,
      );
}

/// Persistent record of what this app downloaded, so the UI can show "already downloaded" and the
/// Downloads page can list history. Entries whose file has since been deleted are dropped lazily.
class LibraryStore extends ChangeNotifier {
  LibraryStore(this._file);

  final File _file;
  final Map<String, LibraryEntry> _entries = {};
  Set<String>? _albumIdsCache;
  Timer? _saveTimer;

  /// Album ids with at least one downloaded track (drives the "downloaded" badge on cards).
  Set<String> get albumIds => _albumIdsCache ??= {for (final e in _entries.values) if (e.albumId.isNotEmpty) e.albumId};

  static Future<LibraryStore> open(Directory dir) async {
    await dir.create(recursive: true);
    final store = LibraryStore(File('${dir.path}${Platform.pathSeparator}library.json'));
    await store._load();
    return store;
  }

  Future<void> _load() async {
    try {
      if (!await _file.exists()) return;
      final data = jsonDecode(await _file.readAsString());
      if (data is List) {
        for (final e in data) {
          if (e is Map) {
            final entry = LibraryEntry.fromJson(e.cast<String, dynamic>());
            _entries[entry.trackKey] = entry;
          }
        }
      }
    } catch (_) {
      // A corrupt index is not worth crashing for: start fresh.
    }
  }

  List<LibraryEntry> get entries => _entries.values.toList()..sort((a, b) => b.at.compareTo(a.at));

  bool has(String trackKey) {
    final e = _entries[trackKey];
    if (e == null) return false;
    if (File(e.path).existsSync()) return true;
    _entries.remove(trackKey);
    _albumIdsCache = null;
    _scheduleSave();
    return false;
  }

  LibraryEntry? entry(String trackKey) => has(trackKey) ? _entries[trackKey] : null;

  /// How many of [trackKeys] are present on disk.
  int countPresent(Iterable<String> trackKeys) => trackKeys.where(has).length;

  void add(LibraryEntry e) {
    _entries[e.trackKey] = e;
    _albumIdsCache = null;
    _scheduleSave();
    notifyListeners();
  }

  void remove(String trackKey) {
    if (_entries.remove(trackKey) != null) {
      _albumIdsCache = null;
      _scheduleSave();
      notifyListeners();
    }
  }

  void clear() {
    _entries.clear();
    _albumIdsCache = null;
    _scheduleSave();
    notifyListeners();
  }

  void _scheduleSave() {
    _saveTimer?.cancel();
    _saveTimer = Timer(const Duration(milliseconds: 600), save);
  }

  Future<void> save() async {
    _saveTimer?.cancel();
    try {
      final tmp = File('${_file.path}.tmp');
      await tmp.writeAsString(jsonEncode(_entries.values.map((e) => e.toJson()).toList()));
      await tmp.rename(_file.path);
    } catch (_) {
      // Non-fatal: the index is a convenience, files on disk are the source of truth.
    }
  }

  @override
  void dispose() {
    _saveTimer?.cancel();
    super.dispose();
  }
}
