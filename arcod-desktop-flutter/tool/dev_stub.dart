// Local fake Arcod backend for trying the app without touching the real API:
//   dart run tool/dev_stub.dart            (listens on 127.0.0.1:8799)
//   flutter run -d windows --dart-define=ARCOD_API_BASE=http://127.0.0.1:8799 --dart-define=ARCOD_DEV_FAKE_AUTH=true
// Needs ffmpeg on PATH to synthesise audio and cover art.
import 'dart:io';
import 'dart:typed_data';

import '../test/support/stub_server.dart';

Future<Uint8List> ff(List<String> args, String out) async {
  final r = await Process.run('ffmpeg', ['-v', 'error', ...args, '-y', out]);
  if (r.exitCode != 0) throw StateError('ffmpeg failed: ${r.stderr}');
  return File(out).readAsBytes();
}

Future<void> main() async {
  final tmp = await Directory.systemTemp.createTemp('arcod_dev_stub');
  final flac = await ff(['-f', 'lavfi', '-i', 'anoisesrc=d=20:c=pink:r=44100', '-c:a', 'flac'], '${tmp.path}/a.flac');
  final mp3 = await ff(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=8', '-c:a', 'libmp3lame', '-b:a', '320k'], '${tmp.path}/a.mp3');
  final covers = <Uint8List>[];
  for (var i = 0; i < 12; i++) {
    final hue = (i * 30) % 360;
    covers.add(await ff(['-f', 'lavfi', '-i', 'gradients=s=600x600:c0=0x${_hex(hue)}:c1=0x${_hex(hue + 70)}:seed=$i:duration=1:rate=1', '-frames:v', '1'], '${tmp.path}/c$i.jpg'));
  }
  final stub = await StubServer.startOn(8799, flac: flac, mp3: mp3, cover: covers.first);
  stub.coverBuilder = (path) {
    final m = RegExp(r'(\d+)').firstMatch(path.split('/').last);
    final n = m == null ? 0 : int.parse(m.group(1)!);
    return covers[n % covers.length];
  };

  const titles = ['Midnight Signals', 'Neon Rain', 'Glass Horizon', 'Paper Satellites', 'Slow Orbit', 'Velvet Static', 'Northern Lights', 'Echoes of Tomorrow', 'Lunar Tides', 'Golden Hour', 'Digital Garden', 'Afterglow'];
  const artists = ['Aurora Nights', 'The Testers', 'Kite & Compass', 'Marlow Vale', 'Sunday Static', 'Orbit Club'];
  Map<String, dynamic> album(int i) => {
        'id': 'alb$i',
        'title': titles[i % titles.length] + (i >= titles.length ? ' ${i ~/ titles.length + 1}' : ''),
        'version': i % 5 == 0 ? 'Deluxe' : null,
        'artist': {'id': 70 + i % artists.length, 'name': artists[i % artists.length]},
        'image': {'small': '${stub.base}/cover/$i.jpg', 'large': '${stub.base}/cover/${i}_600.jpg'},
        'release_date_original': '${2012 + i % 12}-0${1 + i % 9}-1${i % 9}',
        'tracks_count': 8 + i % 7,
        'maximum_bit_depth': i % 3 == 0 ? 16 : 24,
        'maximum_sampling_rate': i % 3 == 0 ? 44.1 : 96,
        'hires': i % 3 != 0,
        'parental_warning': i % 7 == 3,
        'streamable': true,
      };
  stub.searchOverride = {
    'albums': {'limit': 50, 'offset': 0, 'total': 36, 'items': [for (var i = 0; i < 36; i++) album(i)]},
    'tracks': {
      'limit': 50,
      'offset': 0,
      'total': 8,
      'items': [
        for (var i = 0; i < 8; i++)
          {
            ...StubServer.trackJson(stub.base, i + 1),
            'title': 'Track title number ${i + 1}',
            'album': album(i),
          },
      ],
    },
    'artists': {
      'limit': 50,
      'offset': 0,
      'total': 6,
      'items': [for (var i = 0; i < 6; i++) {'id': 70 + i, 'name': artists[i], 'albums_count': 4 + i * 3, 'image': {'large': '${stub.base}/cover/${i + 4}.jpg'}}],
    },
  };
  stub.albumOverride = (id) {
    final n = int.tryParse(id.replaceAll(RegExp(r'\D'), '')) ?? 0;
    final base = StubServer.albumFixture(stub.base, id: id, discs: n % 4 == 1 ? 2 : 1);
    final a = album(n);
    return {...base, ...a, 'media_count': base['media_count'], 'tracks': base['tracks'], 'label': {'id': 1, 'name': 'Arcod Records'}, 'genre': {'id': 1, 'name': 'Electronic'}};
  };
  stdout.writeln('READY ${stub.base}');
}

String _hex(int hue) {
  final h = (hue % 360) / 60.0;
  final c = 0.8, x = c * (1 - ((h % 2) - 1).abs());
  final (r, g, b) = switch (h.floor()) { 0 => (c, x, 0.0), 1 => (x, c, 0.0), 2 => (0.0, c, x), 3 => (0.0, x, c), 4 => (x, 0.0, c), _ => (c, 0.0, x) };
  String h2(double v) => ((v + 0.1) * 255).clamp(0, 255).round().toRadixString(16).padLeft(2, '0');
  return '${h2(r)}${h2(g)}${h2(b)}';
}
