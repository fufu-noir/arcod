/// Pure-Dart audio tagging: Vorbis comments + front cover for FLAC, ID3v2.3 for MP3.
/// No native dependency, so it behaves the same on Windows, macOS and Linux.
library;

import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

class TrackTags {
  const TrackTags({
    required this.title,
    required this.artist,
    required this.album,
    this.albumArtist = '',
    this.trackNumber = 0,
    this.totalTracks = 0,
    this.discNumber = 0,
    this.totalDiscs = 0,
    this.date = '',
    this.genre = '',
    this.label = '',
    this.copyright = '',
    this.isrc = '',
    this.upc = '',
    this.composer = '',
    this.lyrics = '',
  });

  final String title;
  final String artist;
  final String album;
  final String albumArtist;
  final int trackNumber;
  final int totalTracks;
  final int discNumber;
  final int totalDiscs;
  final String date; // YYYY or YYYY-MM-DD
  final String genre;
  final String label;
  final String copyright;
  final String isrc;
  final String upc;
  final String composer;
  final String lyrics;

  String get year => date.length >= 4 ? date.substring(0, 4) : '';
}

// ───────────────────────── image helpers ─────────────────────────

String imageMime(Uint8List data) {
  if (data.length > 3 && data[0] == 0xFF && data[1] == 0xD8) return 'image/jpeg';
  if (data.length > 8 && data[0] == 0x89 && data[1] == 0x50 && data[2] == 0x4E && data[3] == 0x47) return 'image/png';
  return 'image/jpeg';
}

/// (width, height) of a JPEG or PNG, or (0, 0) when it cannot be determined.
(int, int) imageSize(Uint8List d) {
  if (d.length > 24 && d[0] == 0x89 && d[1] == 0x50) {
    final bd = ByteData.sublistView(d);
    return (bd.getUint32(16), bd.getUint32(20));
  }
  if (d.length > 4 && d[0] == 0xFF && d[1] == 0xD8) {
    var i = 2;
    while (i + 9 < d.length) {
      if (d[i] != 0xFF) {
        i++;
        continue;
      }
      final marker = d[i + 1];
      if (marker == 0xD8 || marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
        i += 2;
        continue;
      }
      final len = (d[i + 2] << 8) | d[i + 3];
      final isSof = marker >= 0xC0 && marker <= 0xCF && marker != 0xC4 && marker != 0xC8 && marker != 0xCC;
      if (isSof) {
        final h = (d[i + 5] << 8) | d[i + 6];
        final w = (d[i + 7] << 8) | d[i + 8];
        return (w, h);
      }
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return (0, 0);
}

// ───────────────────────── byte helpers ─────────────────────────

void _u32be(BytesBuilder b, int v) => b.add([(v >> 24) & 0xFF, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF]);
void _u32le(BytesBuilder b, int v) => b.add([v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >> 24) & 0xFF]);

// ───────────────────────── FLAC ─────────────────────────

/// Vorbis comment block body (vendor + KEY=value pairs, little-endian lengths).
Uint8List buildVorbisComment(TrackTags t, {String vendor = 'Arcod Desktop'}) {
  final fields = <String>[];
  void add(String key, String value) {
    final v = value.trim();
    if (v.isNotEmpty) fields.add('$key=$v');
  }

  add('TITLE', t.title);
  add('ARTIST', t.artist);
  add('ALBUM', t.album);
  add('ALBUMARTIST', t.albumArtist);
  if (t.trackNumber > 0) add('TRACKNUMBER', '${t.trackNumber}');
  if (t.totalTracks > 0) {
    add('TRACKTOTAL', '${t.totalTracks}');
    add('TOTALTRACKS', '${t.totalTracks}');
  }
  if (t.discNumber > 0) add('DISCNUMBER', '${t.discNumber}');
  if (t.totalDiscs > 0) {
    add('DISCTOTAL', '${t.totalDiscs}');
    add('TOTALDISCS', '${t.totalDiscs}');
  }
  add('DATE', t.date);
  add('GENRE', t.genre);
  add('ORGANIZATION', t.label);
  add('COPYRIGHT', t.copyright);
  add('ISRC', t.isrc);
  add('BARCODE', t.upc);
  add('COMPOSER', t.composer);
  // Vorbis comments are free-form lines; a multi-line value is legal.
  add('LYRICS', t.lyrics);

  final b = BytesBuilder();
  final vendorBytes = utf8.encode(vendor);
  _u32le(b, vendorBytes.length);
  b.add(vendorBytes);
  _u32le(b, fields.length);
  for (final f in fields) {
    final bytes = utf8.encode(f);
    _u32le(b, bytes.length);
    b.add(bytes);
  }
  return b.toBytes();
}

/// FLAC METADATA_BLOCK_PICTURE body for a front cover.
Uint8List buildFlacPicture(Uint8List image) {
  final mime = utf8.encode(imageMime(image));
  final (w, h) = imageSize(image);
  final b = BytesBuilder();
  _u32be(b, 3); // front cover
  _u32be(b, mime.length);
  b.add(mime);
  _u32be(b, 0); // description length
  _u32be(b, w);
  _u32be(b, h);
  _u32be(b, 24);
  _u32be(b, 0); // not indexed
  _u32be(b, image.length);
  b.add(image);
  return b.toBytes();
}

class FlacFormatException implements Exception {
  FlacFormatException(this.message);
  final String message;
  @override
  String toString() => 'FlacFormatException: $message';
}

class _FlacBlock {
  _FlacBlock(this.type, this.data);
  final int type;
  final Uint8List data;
}

/// Rewrites [path] with fresh Vorbis comments and (optionally) a front cover, keeping STREAMINFO,
/// SEEKTABLE, APPLICATION and CUESHEET blocks and the audio frames untouched. The file is replaced
/// atomically; on any error the original stays intact.
Future<void> writeFlacTags(String path, TrackTags tags, {Uint8List? cover}) async {
  final file = File(path);
  final raf = await file.open();
  final tmp = File('$path.tagging');
  try {
    var offset = 0;
    var head = await raf.read(10);
    if (head.length >= 10 && head[0] == 0x49 && head[1] == 0x44 && head[2] == 0x33) {
      // ID3v2 in front of a FLAC stream (legal, seen in the wild): skip it.
      final size = (head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9];
      offset = 10 + size + ((head[5] & 0x10) != 0 ? 10 : 0);
    }
    await raf.setPosition(offset);
    final magic = await raf.read(4);
    if (magic.length < 4 || magic[0] != 0x66 || magic[1] != 0x4C || magic[2] != 0x61 || magic[3] != 0x43) {
      throw FlacFormatException('not a FLAC stream');
    }

    final kept = <_FlacBlock>[];
    var last = false;
    while (!last) {
      final h = await raf.read(4);
      if (h.length < 4) throw FlacFormatException('truncated metadata');
      last = (h[0] & 0x80) != 0;
      final type = h[0] & 0x7F;
      final len = (h[1] << 16) | (h[2] << 8) | h[3];
      final data = await raf.read(len);
      if (data.length < len) throw FlacFormatException('truncated metadata block');
      // 1 PADDING, 4 VORBIS_COMMENT, 6 PICTURE are replaced; the rest is preserved.
      if (type == 1 || type == 4 || type == 6) continue;
      kept.add(_FlacBlock(type, data));
    }
    if (kept.isEmpty || kept.first.type != 0) throw FlacFormatException('missing STREAMINFO');
    final audioStart = await raf.position();

    final blocks = [...kept, _FlacBlock(4, buildVorbisComment(tags))];
    if (cover != null && cover.isNotEmpty) {
      final pic = buildFlacPicture(cover);
      if (pic.length < 0xFFFFFF) blocks.add(_FlacBlock(6, pic));
    }

    final sink = tmp.openWrite();
    try {
      sink.add(const [0x66, 0x4C, 0x61, 0x43]);
      for (var i = 0; i < blocks.length; i++) {
        final blk = blocks[i];
        final isLast = i == blocks.length - 1;
        final len = blk.data.length;
        sink.add([(isLast ? 0x80 : 0) | blk.type, (len >> 16) & 0xFF, (len >> 8) & 0xFF, len & 0xFF]);
        sink.add(blk.data);
      }
      await raf.setPosition(audioStart);
      while (true) {
        final chunk = await raf.read(1 << 20);
        if (chunk.isEmpty) break;
        sink.add(chunk);
      }
      await sink.flush();
    } finally {
      await sink.close();
    }
  } catch (_) {
    if (await tmp.exists()) await tmp.delete();
    rethrow;
  } finally {
    await raf.close();
  }
  await tmp.rename(path);
}

// ───────────────────────── MP3 / ID3v2.3 ─────────────────────────

Uint8List _utf16WithBom(String s) {
  final b = BytesBuilder();
  b.add(const [0xFF, 0xFE]);
  for (final unit in s.codeUnits) {
    b.add([unit & 0xFF, (unit >> 8) & 0xFF]);
  }
  return b.toBytes();
}

Uint8List _frame(String id, Uint8List body) {
  final b = BytesBuilder();
  b.add(ascii.encode(id));
  _u32be(b, body.length); // ID3v2.3 frame sizes are plain big-endian, not syncsafe
  b.add(const [0, 0]);
  b.add(body);
  return b.toBytes();
}

Uint8List _textFrame(String id, String text) {
  final b = BytesBuilder();
  b.addByte(1); // UTF-16 with BOM
  b.add(_utf16WithBom(text));
  b.add(const [0, 0]);
  return _frame(id, b.toBytes());
}

/// Complete ID3v2.3 tag (header + frames) for [t].
Uint8List buildId3v23(TrackTags t, {Uint8List? cover}) {
  final frames = BytesBuilder();
  void text(String id, String value) {
    if (value.trim().isNotEmpty) frames.add(_textFrame(id, value.trim()));
  }

  text('TIT2', t.title);
  text('TPE1', t.artist);
  text('TPE2', t.albumArtist);
  text('TALB', t.album);
  if (t.trackNumber > 0) text('TRCK', t.totalTracks > 0 ? '${t.trackNumber}/${t.totalTracks}' : '${t.trackNumber}');
  if (t.discNumber > 0) text('TPOS', t.totalDiscs > 0 ? '${t.discNumber}/${t.totalDiscs}' : '${t.discNumber}');
  text('TYER', t.year);
  text('TCON', t.genre);
  text('TPUB', t.label);
  text('TCOP', t.copyright);
  text('TSRC', t.isrc);
  text('TCOM', t.composer);

  if (t.lyrics.trim().isNotEmpty) {
    final b = BytesBuilder();
    b.addByte(1);
    b.add(ascii.encode('eng'));
    b.add(_utf16WithBom('')); // empty content descriptor
    b.add(const [0, 0]);
    b.add(_utf16WithBom(t.lyrics));
    b.add(const [0, 0]);
    frames.add(_frame('USLT', b.toBytes()));
  }

  if (cover != null && cover.isNotEmpty) {
    final b = BytesBuilder();
    b.addByte(0); // ISO-8859-1 for mime + description
    b.add(ascii.encode(imageMime(cover)));
    b.addByte(0);
    b.addByte(3); // front cover
    b.addByte(0); // empty description
    b.add(cover);
    frames.add(_frame('APIC', b.toBytes()));
  }

  final body = frames.toBytes();
  final size = body.length;
  final header = BytesBuilder()
    ..add(ascii.encode('ID3'))
    ..add(const [3, 0, 0])
    ..add([(size >> 21) & 0x7F, (size >> 14) & 0x7F, (size >> 7) & 0x7F, size & 0x7F]);
  return (BytesBuilder()..add(header.toBytes())..add(body)).toBytes();
}

/// Replaces any existing ID3v2 (leading) / ID3v1 (trailing) tags with a fresh ID3v2.3 tag.
Future<void> writeMp3Tags(String path, TrackTags tags, {Uint8List? cover}) async {
  final file = File(path);
  final data = await file.readAsBytes();
  var start = 0;
  var end = data.length;
  if (data.length > 10 && data[0] == 0x49 && data[1] == 0x44 && data[2] == 0x33) {
    final size = (data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9];
    start = 10 + size + ((data[5] & 0x10) != 0 ? 10 : 0);
    if (start > data.length) start = 0;
  }
  if (end - start > 128 && data[end - 128] == 0x54 && data[end - 127] == 0x41 && data[end - 126] == 0x47) {
    end -= 128;
  }
  final tmp = File('$path.tagging');
  try {
    final sink = tmp.openWrite();
    try {
      sink.add(buildId3v23(tags, cover: cover));
      sink.add(Uint8List.sublistView(data, start, end));
      await sink.flush();
    } finally {
      await sink.close();
    }
    await tmp.rename(path);
  } catch (_) {
    if (await tmp.exists()) await tmp.delete();
    rethrow;
  }
}
