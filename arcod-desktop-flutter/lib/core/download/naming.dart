/// File / folder naming for downloads.
///
/// A template is a path with `{token}` placeholders, `/` separating folders. The extension is
/// appended automatically. Tokens:
///
/// | token            | value                                                          |
/// |------------------|----------------------------------------------------------------|
/// | `{artist}`       | album artist (what the album is filed under)                   |
/// | `{track_artist}` | track performer                                                |
/// | `{album}`        | album title (with version, e.g. "Deluxe")                      |
/// | `{title}`        | track title (with version)                                     |
/// | `{track}`        | track number, zero-padded to 2 digits                          |
/// | `{track_raw}`    | track number without padding                                   |
/// | `{disc}`         | disc number                                                    |
/// | `{disc_prefix}`  | `"1-"` style prefix, only for multi-disc albums, else empty    |
/// | `{year}`         | release year                                                   |
/// | `{date}`         | full release date                                              |
/// | `{label}`        | record label                                                   |
/// | `{genre}`        | genre                                                          |
/// | `{quality}`      | e.g. `FLAC 24-96`, `FLAC 16-44.1`, `MP3 320`                   |
/// | `{format}`       | `FLAC` / `MP3`                                                 |
library;

import 'dart:math' as math;

import '../api/models.dart';

class NamingContext {
  const NamingContext({
    required this.track,
    required this.album,
    required this.format,
    required this.qualityId,
    required this.multiDisc,
  });
  final Track track;
  final Album album;
  final String format; // FLAC | MP3
  final int qualityId;
  final bool multiDisc;
}

const _reserved = {
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
};

/// Makes one path segment safe on Windows (strictest of the platforms we target).
String sanitizeSegment(String input, {int maxLength = 120}) {
  var s = input
      // control characters
      .replaceAll(RegExp(r'[\u0000-\u001F\u007F]'), '')
      // "Title: Subtitle" reads best as "Title - Subtitle"
      .replaceAll(RegExp(r'\s*:\s*'), ' - ')
      .replaceAll(RegExp(r'[<>"|?*]'), '')
      .replaceAll(RegExp(r'[\\/]'), '-')
      .replaceAll(RegExp(r'\s+'), ' ')
      .trim();
  // Windows silently strips trailing dots/spaces, which breaks lookups later.
  s = s.replaceAll(RegExp(r'[. ]+$'), '');
  s = s.replaceAll(RegExp(r'^\.+'), '');
  if (s.length > maxLength) s = s.substring(0, maxLength).trimRight().replaceAll(RegExp(r'[. ]+$'), '');
  if (s.isEmpty) return 'Unknown';
  final stem = s.split('.').first.toUpperCase();
  if (_reserved.contains(stem)) s = '_$s';
  return s;
}

String _pad2(int n) => n.toString().padLeft(2, '0');

String qualityTag(String format, int qualityId, Album album) {
  if (format == 'MP3') return 'MP3 320';
  switch (qualityId) {
    case 6:
      return 'FLAC 16-44.1';
    case 7:
      return 'FLAC ${math.min(album.maxBitDepth, 24)}-${_rate(math.min(album.maxSamplingRate, 96))}';
    case 27:
      return 'FLAC ${album.maxBitDepth}-${_rate(album.maxSamplingRate)}';
    default:
      return 'FLAC';
  }
}

String _rate(double r) => r == r.roundToDouble() ? r.toStringAsFixed(0) : r.toString();

String _resolveToken(String token, NamingContext c) {
  final t = c.track;
  final a = c.album;
  switch (token) {
    case 'artist':
      return a.artistName.isNotEmpty ? a.artistName : t.artistName;
    case 'track_artist':
      return t.artistName.isNotEmpty ? t.artistName : a.artistName;
    case 'album':
      return a.displayTitle;
    case 'title':
      return t.displayTitle;
    case 'track':
      return _pad2(t.trackNumber);
    case 'track_raw':
      return t.trackNumber.toString();
    case 'disc':
      return t.mediaNumber.toString();
    case 'disc_prefix':
      return c.multiDisc ? '${t.mediaNumber}-' : '';
    case 'year':
      return a.year;
    case 'date':
      return a.releaseDate;
    case 'label':
      return a.label;
    case 'genre':
      return a.genre;
    case 'quality':
      return qualityTag(c.format, c.qualityId, a);
    case 'format':
      return c.format;
    default:
      // Unknown token: keep it visible instead of silently dropping part of the name.
      return '{$token}';
  }
}

/// Tokens the template engine understands (used for validation and the settings hint).
const Set<String> kKnownTokens = {
  'artist', 'track_artist', 'album', 'title', 'track', 'track_raw', 'disc', 'disc_prefix',
  'year', 'date', 'label', 'genre', 'quality', 'format',
};

/// Returns the unknown tokens used by [template] (empty when valid).
List<String> unknownTokens(String template) => RegExp(r'\{([a-z_]+)\}')
    .allMatches(template)
    .map((m) => m.group(1)!)
    .where((t) => !kKnownTokens.contains(t))
    .toSet()
    .toList();

/// Builds the relative path segments (folders + file name WITHOUT extension, then extension
/// appended to the last segment) for [template].
List<String> buildRelativePath(String template, NamingContext c) {
  final raw = template.trim().isEmpty ? '{artist}/{album}/{disc_prefix}{track} - {title}' : template;
  final rawSegments = raw.split(RegExp(r'[\\/]')).where((s) => s.trim().isNotEmpty).toList();
  final segments = <String>[];
  for (var i = 0; i < rawSegments.length; i++) {
    final resolved = rawSegments[i].replaceAllMapped(RegExp(r'\{([a-z_]+)\}'), (m) => _resolveToken(m.group(1)!, c));
    // A segment made only of empty tokens/separators (e.g. "{disc_prefix}") disappears.
    final cleaned = resolved.replaceAll(RegExp(r'[\s\-_.()\[\]]+'), '').isEmpty ? '' : resolved;
    if (cleaned.isEmpty) continue;
    segments.add(sanitizeSegment(cleaned));
  }
  if (segments.isEmpty) segments.add(sanitizeSegment(c.track.displayTitle));
  final ext = c.format == 'MP3' ? 'mp3' : 'flac';
  segments[segments.length - 1] = '${segments.last}.$ext';
  return segments;
}

/// Joins [root] with the template path, shortening the longest segments (folders included)
/// until the full path fits Windows' classic 260-character limit.
String buildFullPath(String root, String template, NamingContext c, {String separator = r'\', int maxPath = 240}) {
  final segments = buildRelativePath(template, c);
  final cleanRoot = root.replaceAll(RegExp(r'[\\/]+$'), '');
  String join(List<String> segs) => [cleanRoot, ...segs].join(separator);

  // Work on stems so the extension of the last segment survives shortening.
  final last = segments.last;
  final dot = last.lastIndexOf('.');
  final ext = dot > 0 ? last.substring(dot) : '';
  final stems = [...segments]..[segments.length - 1] = dot > 0 ? last.substring(0, dot) : last;

  String assemble() => join([for (var i = 0; i < stems.length; i++) i == stems.length - 1 ? '${stems[i]}$ext' : stems[i]]);

  const minLen = 8;
  var path = assemble();
  while (path.length > maxPath) {
    var idx = -1;
    for (var i = 0; i < stems.length; i++) {
      if (stems[i].length > minLen && (idx == -1 || stems[i].length > stems[idx].length)) idx = i;
    }
    if (idx == -1) break; // nothing left to shorten
    final over = path.length - maxPath;
    final cut = math.min(over, stems[idx].length - minLen);
    stems[idx] = stems[idx].substring(0, stems[idx].length - cut).trimRight().replaceAll(RegExp(r'[. ]+$'), '');
    if (stems[idx].isEmpty) stems[idx] = 'x';
    path = assemble();
  }
  return path;
}

/// Next free "name (2).ext" for the keep-both policy.
String withNumericSuffix(String path, bool Function(String) exists) {
  final dot = path.lastIndexOf('.');
  final stem = dot > 0 ? path.substring(0, dot) : path;
  final ext = dot > 0 ? path.substring(dot) : '';
  var n = 2;
  while (exists('$stem ($n)$ext')) {
    n++;
  }
  return '$stem ($n)$ext';
}
