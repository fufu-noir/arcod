/// Tolerant models over the backend's JSON. Qobuz responses are raw Qobuz API JSON; Tidal is
/// normalised by the backend to the same shape with `_source: 'tidal'`.
library;

enum MusicSource { qobuz, tidal }

String _str(dynamic v, [String fallback = '']) {
  if (v == null) return fallback;
  if (v is String) return v;
  if (v is num) return v.toString();
  return fallback;
}

int _int(dynamic v, [int fallback = 0]) {
  if (v is int) return v;
  if (v is num) return v.toInt();
  if (v is String) return int.tryParse(v) ?? fallback;
  return fallback;
}

double _dbl(dynamic v, [double fallback = 0]) {
  if (v is num) return v.toDouble();
  if (v is String) return double.tryParse(v) ?? fallback;
  return fallback;
}

bool _bool(dynamic v) => v == true;

/// Qobuz returns names either as a string or as `{display: "..."}`.
String _name(dynamic v, [String fallback = '']) {
  if (v is Map) return _str(v['display'], fallback);
  return _str(v, fallback);
}

Map<String, dynamic> _map(dynamic v) => v is Map ? v.cast<String, dynamic>() : const {};
List<dynamic> _list(dynamic v) => v is List ? v : const [];

MusicSource sourceOf(Map<String, dynamic> json) =>
    json['_source'] == 'tidal' ? MusicSource.tidal : MusicSource.qobuz;

class ArtistRef {
  const ArtistRef({required this.id, required this.name, this.roles = const []});
  final String id;
  final String name;
  final List<String> roles;
}

class Artist {
  const Artist({
    required this.id,
    required this.name,
    this.imageUrl,
    this.albumsCount = 0,
    this.source = MusicSource.qobuz,
    this.biography = '',
  });

  final String id;
  final String name;
  final String? imageUrl;
  final int albumsCount;
  final MusicSource source;
  final String biography;

  factory Artist.fromJson(Map<String, dynamic> json) {
    final image = json['image'];
    String? url;
    if (image is Map) {
      url = _str(image['large'], '');
      if (url.isEmpty) url = _str(image['medium'], '');
      if (url.isEmpty) url = _str(image['small'], '');
      if (url.isEmpty) url = null;
    }
    // /artist/page style: images.portrait {hash, format}
    final portrait = _map(_map(json['images'])['portrait']);
    if (url == null && portrait['hash'] != null) {
      url = 'https://static.qobuz.com/images/artists/covers/medium/${portrait['hash']}.${_str(portrait['format'], 'jpg')}';
    }
    return Artist(
      id: _str(json['id']),
      name: _name(json['name']),
      imageUrl: url,
      albumsCount: _int(json['albums_count']),
      source: sourceOf(json),
      biography: _str(_map(json['biography'])['content']),
    );
  }
}

class Album {
  const Album({
    required this.id,
    required this.title,
    required this.artistName,
    this.version,
    this.artistId = '',
    this.artists = const [],
    this.coverSmall = '',
    this.coverLarge = '',
    this.releaseDate = '',
    this.tracksCount = 0,
    this.hires = false,
    this.maxBitDepth = 16,
    this.maxSamplingRate = 44.1,
    this.explicit = false,
    this.streamable = true,
    this.label = '',
    this.genre = '',
    this.upc = '',
    this.copyright = '',
    this.duration = 0,
    this.mediaCount = 1,
    this.tracks = const [],
    this.source = MusicSource.qobuz,
  });

  final String id;
  final String title;
  final String? version;
  final String artistName;
  final String artistId;
  final List<ArtistRef> artists;
  final String coverSmall;
  final String coverLarge;
  final String releaseDate; // YYYY-MM-DD when known
  final int tracksCount;
  final bool hires;
  final int maxBitDepth;
  final double maxSamplingRate;
  final bool explicit;
  final bool streamable;
  final String label;
  final String genre;
  final String upc;
  final String copyright;
  final int duration;
  final int mediaCount;
  final List<Track> tracks;
  final MusicSource source;

  String get displayTitle => (version != null && version!.isNotEmpty) ? '$title ($version)' : title;
  String get year => releaseDate.length >= 4 ? releaseDate.substring(0, 4) : '';

  /// Cover URL at the largest size Qobuz offers (`..._600.jpg` -> `..._org.jpg`).
  String get coverOriginal {
    final large = coverLarge;
    if (large.isEmpty) return large;
    if (source == MusicSource.qobuz && large.endsWith('_600.jpg')) {
      return '${large.substring(0, large.length - 8)}_org.jpg';
    }
    return large;
  }

  String get qualityLabel {
    if (maxBitDepth > 16 || hires) {
      final rate = maxSamplingRate == maxSamplingRate.roundToDouble()
          ? maxSamplingRate.toStringAsFixed(0)
          : maxSamplingRate.toString();
      return '$maxBitDepth-bit / $rate kHz';
    }
    return '16-bit / 44.1 kHz';
  }

  Album copyWith({List<Track>? tracks, String? artistName}) => Album(
        id: id,
        title: title,
        version: version,
        artistName: artistName ?? this.artistName,
        artistId: artistId,
        artists: artists,
        coverSmall: coverSmall,
        coverLarge: coverLarge,
        releaseDate: releaseDate,
        tracksCount: tracksCount,
        hires: hires,
        maxBitDepth: maxBitDepth,
        maxSamplingRate: maxSamplingRate,
        explicit: explicit,
        streamable: streamable,
        label: label,
        genre: genre,
        upc: upc,
        copyright: copyright,
        duration: duration,
        mediaCount: mediaCount,
        tracks: tracks ?? this.tracks,
        source: source,
      );

  factory Album.fromJson(Map<String, dynamic> json, {String fallbackArtist = ''}) {
    final image = _map(json['image']);
    final artistMap = _map(json['artist']);
    final artists = _list(json['artists'])
        .whereType<Map>()
        .map((a) => ArtistRef(
              id: _str(a['id']),
              name: _name(a['name']),
              roles: _list(a['roles']).map((r) => r.toString()).toList(),
            ))
        .where((a) => a.name.isNotEmpty)
        .toList();

    var artistName = _name(artistMap['name']);
    if (artistName.isEmpty && artists.isNotEmpty) artistName = artists.first.name;
    if (artistName.isEmpty) artistName = fallbackArtist;

    // Release lists (artist/getReleasesList) nest quality info under audio_info/rights/dates.
    final audio = _map(json['audio_info']);
    final rights = _map(json['rights']);
    final dates = _map(json['dates']);

    var releaseDate = _str(json['release_date_original']);
    if (releaseDate.isEmpty) releaseDate = _str(dates['original']);
    if (releaseDate.isEmpty) releaseDate = _str(json['release_date_stream']);
    if (releaseDate.isEmpty) {
      final ts = _int(json['released_at']);
      if (ts > 0) releaseDate = DateTime.fromMillisecondsSinceEpoch(ts * 1000, isUtc: true).toIso8601String().substring(0, 10);
    }

    final trackItems = _list(_map(json['tracks'])['items']);
    final source = sourceOf(json);
    final tracks = <Track>[];
    final partial = Album(
      id: _str(json['id']),
      title: _str(json['title']),
      version: json['version'] == null ? null : _str(json['version']),
      artistName: artistName,
      source: source,
    );
    for (final t in trackItems) {
      if (t is Map) tracks.add(Track.fromJson(t.cast<String, dynamic>(), parentAlbum: partial));
    }

    final bitDepth = _int(json['maximum_bit_depth'], _int(audio['maximum_bit_depth'], 16));
    final rate = _dbl(json['maximum_sampling_rate'], _dbl(audio['maximum_sampling_rate'], 44.1));

    return Album(
      id: _str(json['id']),
      title: _str(json['title']),
      version: json['version'] == null || _str(json['version']).isEmpty ? null : _str(json['version']),
      artistName: artistName,
      artistId: _str(artistMap['id']).isNotEmpty ? _str(artistMap['id']) : (artists.isNotEmpty ? artists.first.id : ''),
      artists: artists,
      coverSmall: _str(image['small'], _str(image['thumbnail'])),
      coverLarge: _str(image['large'], _str(image['small'])),
      releaseDate: releaseDate,
      tracksCount: _int(json['tracks_count'], trackItems.length),
      hires: _bool(json['hires']) || _bool(json['hires_streamable']) || bitDepth > 16,
      maxBitDepth: bitDepth,
      maxSamplingRate: rate,
      explicit: _bool(json['parental_warning']),
      streamable: json.containsKey('streamable') ? _bool(json['streamable']) : (rights.isEmpty ? true : _bool(rights['streamable'])),
      label: _name(_map(json['label'])['name']),
      genre: _name(_map(json['genre'])['name']),
      upc: _str(json['upc']),
      copyright: _str(json['copyright']),
      duration: _int(json['duration']),
      mediaCount: _int(json['media_count'], 1),
      tracks: tracks,
      source: source,
    );
  }
}

class Track {
  const Track({
    required this.id,
    required this.title,
    required this.artistName,
    this.version,
    this.trackNumber = 1,
    this.mediaNumber = 1,
    this.duration = 0,
    this.composer = '',
    this.isrc = '',
    this.copyright = '',
    this.explicit = false,
    this.streamable = true,
    this.hires = false,
    this.maxBitDepth = 16,
    this.maxSamplingRate = 44.1,
    this.album,
    this.source = MusicSource.qobuz,
  });

  final String id;
  final String title;
  final String? version;
  final String artistName;
  final int trackNumber;
  final int mediaNumber;
  final int duration; // seconds
  final String composer;
  final String isrc;
  final String copyright;
  final bool explicit;
  final bool streamable;
  final bool hires;
  final int maxBitDepth;
  final double maxSamplingRate;
  final Album? album;
  final MusicSource source;

  String get displayTitle => (version != null && version!.isNotEmpty) ? '$title ($version)' : title;

  Track withAlbum(Album a) => Track(
        id: id,
        title: title,
        artistName: artistName,
        version: version,
        trackNumber: trackNumber,
        mediaNumber: mediaNumber,
        duration: duration,
        composer: composer,
        isrc: isrc,
        copyright: copyright,
        explicit: explicit,
        streamable: streamable,
        hires: hires,
        maxBitDepth: maxBitDepth,
        maxSamplingRate: maxSamplingRate,
        album: a,
        source: source,
      );

  factory Track.fromJson(Map<String, dynamic> json, {Album? parentAlbum}) {
    final performer = _map(json['performer']);
    final albumJson = json['album'];
    Album? album = parentAlbum;
    if (albumJson is Map) {
      album = Album.fromJson(albumJson.cast<String, dynamic>());
    }
    var artistName = _name(performer['name']);
    if (artistName.isEmpty) artistName = album?.artistName ?? '';
    final bitDepth = _int(json['maximum_bit_depth'], 16);
    return Track(
      id: _str(json['id']),
      title: _str(json['title']),
      version: json['version'] == null || _str(json['version']).isEmpty ? null : _str(json['version']),
      artistName: artistName,
      trackNumber: _int(json['track_number'], 1),
      mediaNumber: _int(json['media_number'], 1),
      duration: _int(json['duration']),
      composer: _name(_map(json['composer'])['name']),
      isrc: _str(json['isrc']),
      copyright: _str(json['copyright']),
      explicit: _bool(json['parental_warning']),
      streamable: json.containsKey('streamable') ? _bool(json['streamable']) : true,
      hires: _bool(json['hires']) || bitDepth > 16,
      maxBitDepth: bitDepth,
      maxSamplingRate: _dbl(json['maximum_sampling_rate'], 44.1),
      album: album,
      source: sourceOf(json),
    );
  }
}

class Page<T> {
  const Page({required this.items, this.total = 0, this.offset = 0});
  final List<T> items;
  final int total;
  final int offset;
  bool get hasMore => offset + items.length < total;
}

class SearchResults {
  const SearchResults({
    required this.albums,
    required this.tracks,
    required this.artists,
  });
  final Page<Album> albums;
  final Page<Track> tracks;
  final Page<Artist> artists;

  factory SearchResults.fromJson(Map<String, dynamic> json) {
    Page<R> page<R>(String key, R Function(Map<String, dynamic>) parse) {
      final block = _map(json[key]);
      final items = <R>[];
      for (final item in _list(block['items'])) {
        if (item is Map) {
          try {
            items.add(parse(item.cast<String, dynamic>()));
          } catch (_) {
            // One malformed entry must not blank the whole result list.
          }
        }
      }
      return Page<R>(items: items, total: _int(block['total'], items.length), offset: _int(block['offset']));
    }

    return SearchResults(
      albums: page('albums', (m) => Album.fromJson(m)),
      tracks: page('tracks', (m) => Track.fromJson(m)),
      artists: page('artists', (m) => Artist.fromJson(m)),
    );
  }
}

class Playlist {
  const Playlist({required this.id, required this.name, required this.tracks, this.coverUrl = '', this.owner = ''});
  final String id;
  final String name;
  final String coverUrl;
  final String owner;
  final List<Track> tracks;

  factory Playlist.fromJson(Map<String, dynamic> json) {
    final tracks = <Track>[];
    for (final t in _list(_map(json['tracks'])['items'])) {
      if (t is Map) tracks.add(Track.fromJson(t.cast<String, dynamic>()));
    }
    final images = _list(json['images300']);
    final images150 = _list(json['images150']);
    final cover = images.isNotEmpty
        ? _str(images.first)
        : (images150.isNotEmpty ? _str(images150.first) : '');
    return Playlist(
      id: _str(json['id']),
      name: _str(json['name']),
      owner: _name(_map(json['owner'])['name']),
      coverUrl: cover,
      tracks: tracks,
    );
  }
}
