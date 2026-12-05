import 'package:arcod_desktop/core/api/models.dart';
import 'package:arcod_desktop/core/download/naming.dart';
import 'package:arcod_desktop/core/settings/app_settings.dart';
import 'package:flutter_test/flutter_test.dart';

NamingContext ctx({String title = 'Song', String album = 'Album', String artist = 'Artist', int track = 3, int disc = 1, bool multi = false, String format = 'FLAC', int quality = 27, String date = '2019-06-01'}) {
  final a = Album(id: 'a', title: album, artistName: artist, releaseDate: date, maxBitDepth: 24, maxSamplingRate: 96, label: 'Lbl', genre: 'Rock', mediaCount: multi ? 2 : 1);
  final t = Track(id: '1', title: title, artistName: 'Perf', trackNumber: track, mediaNumber: disc, album: a);
  return NamingContext(track: t, album: a, format: format, qualityId: quality, multiDisc: multi);
}

void main() {
  group('sanitizeSegment', () {
    test('replaces Windows-illegal characters', () {
      expect(sanitizeSegment('AC/DC'), 'AC-DC');
      expect(sanitizeSegment('Who? What* "Now" <3>'), 'Who What Now 3');
      expect(sanitizeSegment('Title: Subtitle'), 'Title - Subtitle');
      expect(sanitizeSegment(r'a\b|c'), 'a-bc');
    });
    test('strips trailing dots/spaces and leading dots', () {
      expect(sanitizeSegment('Album...'), 'Album');
      expect(sanitizeSegment('  name  '), 'name');
      expect(sanitizeSegment('..hidden'), 'hidden');
    });
    test('protects reserved device names and empties', () {
      expect(sanitizeSegment('CON'), '_CON');
      expect(sanitizeSegment('nul.txt'), '_nul.txt');
      expect(sanitizeSegment('???'), 'Unknown');
      expect(sanitizeSegment(''), 'Unknown');
    });
    test('keeps unicode and caps the length', () {
      expect(sanitizeSegment('Café 日本語'), 'Café 日本語');
      expect(sanitizeSegment('x' * 300).length, 120);
    });
  });

  group('buildRelativePath', () {
    test('presets produce the documented layouts', () {
      expect(buildRelativePath(kNamingPresets[0].template, ctx()), ['Artist', 'Album', '03 - Song.flac']);
      expect(buildRelativePath(kNamingPresets[1].template, ctx()), ['Artist', 'Album (2019)', '03 - Song.flac']);
      expect(buildRelativePath(kNamingPresets[2].template, ctx()), ['Artist', 'Album [FLAC 24-96]', '03 - Song.flac']);
      expect(buildRelativePath(kNamingPresets[3].template, ctx()), ['Artist - Album', '03 - Song.flac']);
      expect(buildRelativePath(kNamingPresets[4].template, ctx()), ['Artist', 'Album', 'Perf - Song.flac']);
      expect(buildRelativePath(kNamingPresets[5].template, ctx()), ['Perf - Song.flac']);
    });
    test('disc prefix only for multi-disc albums', () {
      expect(buildRelativePath('{artist}/{album}/{disc_prefix}{track} - {title}', ctx(multi: true, disc: 2)).last, '2-03 - Song.flac');
      expect(buildRelativePath('{artist}/{album}/{disc_prefix}{track} - {title}', ctx()).last, '03 - Song.flac');
    });
    test('an all-empty segment disappears instead of leaving an empty folder', () {
      expect(buildRelativePath('{artist}/{disc_prefix}/{track} - {title}', ctx()), ['Artist', '03 - Song.flac']);
    });
    test('mp3 extension and quality tags', () {
      expect(buildRelativePath('{title} [{quality}]', ctx(format: 'MP3', quality: 5)).last, 'Song [MP3 320].mp3');
      expect(buildRelativePath('{quality}', ctx(quality: 6)).last, 'FLAC 16-44.1.flac');
      expect(buildRelativePath('{quality}', ctx(quality: 7)).last, 'FLAC 24-96.flac');
    });
    test('slashes inside values never create folders', () {
      expect(buildRelativePath('{artist}/{title}', ctx(artist: 'AC/DC', title: 'Back/In Black')), ['AC-DC', 'Back-In Black.flac']);
    });
    test('empty template falls back to a sane default', () {
      expect(buildRelativePath('   ', ctx()), ['Artist', 'Album', '03 - Song.flac']);
    });
    test('unknown tokens are reported and kept visible', () {
      expect(unknownTokens('{artist}/{nope}/{title}'), ['nope']);
      expect(buildRelativePath('{nope}', ctx()).last, contains('nope'));
    });
  });

  group('buildFullPath', () {
    test('joins with the given separator and trims a trailing slash on the root', () {
      expect(buildFullPath(r'C:\Music\', '{artist}/{title}', ctx()), r'C:\Music\Artist\Song.flac');
      expect(buildFullPath('/home/u/Music/', '{artist}/{title}', ctx(), separator: '/'), '/home/u/Music/Artist/Song.flac');
    });
    test('very long names are shortened to stay under the Windows path limit', () {
      final long = 'T' * 118;
      final path = buildFullPath(r'C:\Users\someone\Music\Arcod', '{artist}/{album}/{track} - {title}', ctx(title: long, album: 'A' * 110, artist: 'B' * 110));
      expect(path.length, lessThanOrEqualTo(240));
      expect(path.endsWith('.flac'), isTrue);
    });
  });

  test('withNumericSuffix finds the next free name', () {
    final taken = {'/m/a.flac', '/m/a (2).flac'};
    expect(withNumericSuffix('/m/a.flac', taken.contains), '/m/a (3).flac');
  });
}
