import 'api/models.dart';

enum LinkType { album, track, artist, playlist }

class CatalogLink {
  const CatalogLink(this.type, this.id, this.source);
  final LinkType type;
  final String id;
  final MusicSource source;
}

/// Recognises pasted Qobuz / Tidal links. Returns null for anything that is not a catalogue URL.
CatalogLink? parseCatalogLink(String input) {
  final text = input.trim();
  if (!RegExp(r'^https?://', caseSensitive: false).hasMatch(text)) return null;
  final uri = Uri.tryParse(text);
  if (uri == null) return null;
  final host = uri.host.toLowerCase();
  final segs = uri.pathSegments.where((s) => s.isNotEmpty).toList();

  LinkType? typeOf(String s) => switch (s.toLowerCase()) {
        'album' => LinkType.album,
        'track' => LinkType.track,
        'artist' || 'interpreter' => LinkType.artist,
        'playlist' => LinkType.playlist,
        _ => null,
      };

  if (host == 'qobuz.com' || host.endsWith('.qobuz.com')) {
    // play/open.qobuz.com/<type>/<id>  |  www.qobuz.com/<locale>/<type>/<slug>/<id>
    for (var i = 0; i < segs.length; i++) {
      final type = typeOf(segs[i]);
      if (type == null) continue;
      final rest = segs.sublist(i + 1);
      if (rest.isEmpty) return null;
      final id = rest.last;
      if (RegExp(r'^[a-zA-Z0-9]{1,40}$').hasMatch(id)) return CatalogLink(type, id, MusicSource.qobuz);
      return null;
    }
    return null;
  }

  if (host == 'tidal.com' || host.endsWith('.tidal.com')) {
    for (var i = 0; i < segs.length; i++) {
      final type = typeOf(segs[i]);
      if (type == null) continue;
      if (i + 1 >= segs.length) return null;
      final id = segs[i + 1];
      if (RegExp(r'^[a-zA-Z0-9-]{1,40}$').hasMatch(id)) return CatalogLink(type, id, MusicSource.tidal);
      return null;
    }
  }
  return null;
}
