import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:arcod_desktop/core/download/tagging.dart';
import 'package:flutter_test/flutter_test.dart';

Future<ProcessResult> _run(String exe, List<String> args) => Process.run(exe, args, stdoutEncoding: utf8, stderrEncoding: utf8);

Future<bool> _has(String exe) async {
  try {
    final r = await Process.run(exe, ['-version']);
    return r.exitCode == 0;
  } catch (_) {
    return false;
  }
}

const tags = TrackTags(
  title: 'Café del Mar — Édition 日本語',
  artist: 'Artiste Ünïcode',
  album: 'Album: Test / Edition',
  albumArtist: 'Various Artists',
  trackNumber: 3,
  totalTracks: 12,
  discNumber: 2,
  totalDiscs: 2,
  date: '2021-05-07',
  genre: 'Electronic',
  label: 'Test Label',
  copyright: '© 2021 Test',
  isrc: 'FRXXX2100001',
  upc: '0123456789012',
  composer: 'Some Composer',
  lyrics: '[00:01.00]Line one\n[00:02.00]Ligne deux é',
);

void main() {
  late Directory dir;
  late Uint8List cover;
  var ffmpegOk = false;

  setUpAll(() async {
    ffmpegOk = await _has('ffmpeg');
    dir = await Directory.systemTemp.createTemp('arcod_tag_test');
    if (!ffmpegOk) return;
    final c = File('${dir.path}/cover.jpg');
    final r = await _run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=300x200', '-frames:v', '1', c.path]);
    expect(r.exitCode, 0, reason: r.stderr.toString());
    cover = await c.readAsBytes();
  });

  tearDownAll(() async {
    await dir.delete(recursive: true);
  });

  test('imageSize reads JPEG dimensions', () {
    if (!ffmpegOk) return;
    expect(imageSize(cover), (300, 200));
    expect(imageMime(cover), 'image/jpeg');
  });

  test('FLAC: tags + cover written, audio untouched, file still decodes', () async {
    if (!ffmpegOk || !await _has('ffprobe')) return;
    final path = '${dir.path}/t.flac';
    var r = await _run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'flac', '-metadata', 'title=OLD', '-y', path]);
    expect(r.exitCode, 0, reason: r.stderr.toString());

    Future<String> audioMd5() async {
      final m = await _run('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:a', '-f', 'md5', '-']);
      return m.stdout.toString().trim();
    }

    final before = await audioMd5();
    await writeFlacTags(path, tags, cover: cover);
    expect(await audioMd5(), before, reason: 'audio frames must be byte-identical in effect');
    expect(File('$path.tagging').existsSync(), isFalse);

    r = await _run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path]);
    expect(r.exitCode, 0, reason: r.stderr.toString());
    final info = jsonDecode(r.stdout.toString()) as Map<String, dynamic>;
    final t = ((info['format'] as Map)['tags'] as Map).map((k, v) => MapEntry(k.toString().toLowerCase(), v.toString()));
    expect(t['title'], tags.title);
    expect(t['artist'], tags.artist);
    expect(t['album'], tags.album);
    expect(t['album_artist'] ?? t['albumartist'], 'Various Artists');
    expect(t['track'] ?? t['tracknumber'], '3');
    expect(t['date'], '2021-05-07');
    expect(t['isrc'], 'FRXXX2100001');
    expect(t['lyrics'], tags.lyrics);
    final streams = (info['streams'] as List).cast<Map>();
    expect(streams.any((s) => s['codec_type'] == 'video'), isTrue, reason: 'cover attached as picture stream');

    if (await _has('metaflac')) {
      final m = await _run('metaflac', ['--list', '--block-type=PICTURE', path]);
      expect(m.stdout.toString(), contains('image/jpeg'));
      expect(m.stdout.toString(), contains('type: 3'));
      expect(m.stdout.toString(), contains('300x200'));
      // re-tagging an already tagged file must not duplicate blocks
      await writeFlacTags(path, tags, cover: cover);
      final again = await _run('metaflac', ['--list', '--block-type=VORBIS_COMMENT,PICTURE', path]);
      expect('METADATA block'.allMatches(again.stdout.toString()).length, 2);
    }
  });

  test('FLAC: rejects non-FLAC input and leaves it untouched', () async {
    final path = '${dir.path}/bad.flac';
    await File(path).writeAsBytes(List.filled(2000, 7));
    await expectLater(writeFlacTags(path, tags), throwsA(isA<FlacFormatException>()));
    expect(File(path).lengthSync(), 2000);
    expect(File('$path.tagging').existsSync(), isFalse);
  });

  test('MP3: ID3v2.3 tags + cover, old tags replaced, still decodes', () async {
    if (!ffmpegOk || !await _has('ffprobe')) return;
    final path = '${dir.path}/t.mp3';
    var r = await _run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'libmp3lame', '-b:a', '320k', '-id3v2_version', '3', '-write_id3v1', '1', '-metadata', 'title=OLD', '-y', path]);
    expect(r.exitCode, 0, reason: r.stderr.toString());

    await writeMp3Tags(path, tags, cover: cover);
    r = await _run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path]);
    expect(r.exitCode, 0, reason: r.stderr.toString());
    final info = jsonDecode(r.stdout.toString()) as Map<String, dynamic>;
    final t = ((info['format'] as Map)['tags'] as Map).map((k, v) => MapEntry(k.toString().toLowerCase(), v.toString()));
    expect(t['title'], tags.title);
    expect(t['artist'], tags.artist);
    expect(t['album'], tags.album);
    expect(t['album_artist'], 'Various Artists');
    expect(t['track'], '3/12');
    expect(t['disc'], '2/2');
    expect(t['date'] ?? t['tyer'], startsWith('2021'));
    expect(t['genre'], 'Electronic');
    expect(t['publisher'], 'Test Label');
    expect(t['tsrc'] ?? t['isrc'], 'FRXXX2100001');
    final streams = (info['streams'] as List).cast<Map>();
    expect(streams.any((s) => s['codec_type'] == 'video'), isTrue, reason: 'APIC exposed as attached picture');
    // Old ID3v1 trailer removed, decode clean
    r = await _run('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-']);
    expect(r.exitCode, 0);
    expect(r.stderr.toString().trim(), isEmpty);
    final bytes = await File(path).readAsBytes();
    expect(String.fromCharCodes(bytes.sublist(bytes.length - 128, bytes.length - 125)), isNot('TAG'));
  });
}
