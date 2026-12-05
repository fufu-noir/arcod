// Renders the real app against the local stub backend and saves PNG screenshots to $ARCOD_SHOTS
// (default: system temp). Doubles as a smoke test: no exception may escape any screen.
import 'dart:io';
import 'dart:ui' as ui;

import 'package:arcod_desktop/app/app.dart';
import 'package:arcod_desktop/app/providers.dart';
import 'package:arcod_desktop/core/api/api_client.dart';
import 'package:arcod_desktop/core/auth/auth_backend.dart';
import 'package:arcod_desktop/core/download/library_store.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/stub_server.dart';

Future<ProcessResult> _run(String exe, List<String> args) => Process.run(exe, args);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Directory tmp;
  late Directory shots;
  late StubServer stub;
  late LibraryStore library;
  final boundary = GlobalKey();

  Future<void> loadFont(String family, List<String> paths) async {
    final loader = FontLoader(family);
    for (final p in paths) {
      loader.addFont(Future.value(ByteData.sublistView(File(p).readAsBytesSync())));
    }
    await loader.load();
  }

  setUpAll(() async {
    // flutter_test renders every glyph with the "Ahem" box font unless real fonts are loaded.
    await loadFont('Inter', ['assets/fonts/Inter-Regular.ttf', 'assets/fonts/Inter-Medium.ttf', 'assets/fonts/Inter-SemiBold.ttf', 'assets/fonts/Inter-Bold.ttf']);
    await loadFont('Meub', ['assets/fonts/MEUB.otf']);
    final flutterRoot = Platform.environment['FLUTTER_ROOT'] ?? '${Platform.environment['HOME']}/sdk/flutter';
    await loadFont('MaterialIcons', ['$flutterRoot/bin/cache/artifacts/material_fonts/MaterialIcons-Regular.otf']);
    tmp = await Directory.systemTemp.createTemp('arcod_ui_test');
    shots = Directory(Platform.environment['ARCOD_SHOTS'] ?? '${tmp.path}/shots')..createSync(recursive: true);
    await _run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=3:c=pink:r=44100', '-c:a', 'flac', '-y', '${tmp.path}/a.flac']);
    await _run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:a', 'libmp3lame', '-y', '${tmp.path}/a.mp3']);
    final covers = <Uint8List>[];
    for (var i = 0; i < 12; i++) {
      final hue = (i * 30) % 360;
      await _run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'gradients=s=400x400:c0=0x${(0x300000 + hue * 0x300).toRadixString(16).padLeft(6, '0')}:c1=0x${(0xA040C0 - hue * 0x1000).toRadixString(16).padLeft(6, '0')}:seed=$i:duration=1:rate=1', '-frames:v', '1', '-y', '${tmp.path}/c$i.jpg']);
      covers.add(await File('${tmp.path}/c$i.jpg').readAsBytes());
    }
    stub = await StubServer.start(flac: await File('${tmp.path}/a.flac').readAsBytes(), mp3: await File('${tmp.path}/a.mp3').readAsBytes(), cover: covers.first);
    stub.coverBuilder = (path) => covers[(int.tryParse(RegExp(r'\d+').firstMatch(path.split('/').last)?.group(0) ?? '0') ?? 0) % covers.length];
    const titles = ['Midnight Signals', 'Neon Rain', 'Glass Horizon', 'Paper Satellites', 'Slow Orbit', 'Velvet Static', 'Northern Lights', 'Echoes of Tomorrow'];
    const artists = ['Aurora Nights', 'The Testers', 'Kite & Compass', 'Marlow Vale'];
    Map<String, dynamic> album(int i) => {
          'id': 'alb$i',
          'title': titles[i % titles.length],
          'version': i % 5 == 0 ? 'Deluxe' : null,
          'artist': {'id': 70 + i % artists.length, 'name': artists[i % artists.length]},
          'image': {'small': '${stub.base}/cover/$i.jpg', 'large': '${stub.base}/cover/${i}_600.jpg'},
          'release_date_original': '${2015 + i % 9}-05-1${i % 9}',
          'tracks_count': 8 + i % 5,
          'maximum_bit_depth': i % 3 == 0 ? 16 : 24,
          'maximum_sampling_rate': i % 3 == 0 ? 44.1 : 96,
          'hires': i % 3 != 0,
          'parental_warning': i == 3,
          'streamable': true,
        };
    stub.searchOverride = {
      'albums': {'limit': 50, 'offset': 0, 'total': 16, 'items': [for (var i = 0; i < 16; i++) album(i)]},
      'tracks': {
        'limit': 50,
        'offset': 0,
        'total': 5,
        'items': [for (var i = 0; i < 5; i++) {...StubServer.trackJson(stub.base, i + 1), 'title': 'Track title number ${i + 1}', 'album': album(i)}],
      },
      'artists': {
        'limit': 50,
        'offset': 0,
        'total': 4,
        'items': [for (var i = 0; i < 4; i++) {'id': 70 + i, 'name': artists[i], 'albums_count': 4 + i * 3, 'image': {'large': '${stub.base}/cover/${i + 4}.jpg'}}],
      },
    };
    stub.albumOverride = (id) {
      final n = int.tryParse(id.replaceAll(RegExp(r'\D'), '')) ?? 0;
      final base = StubServer.albumFixture(stub.base, id: id);
      return {...base, ...album(n), 'media_count': 2, 'tracks': base['tracks'], 'label': {'id': 1, 'name': 'Arcod Records'}, 'genre': {'id': 1, 'name': 'Electronic'}};
    };
  });

  tearDownAll(() async {
    await stub.close();
    // keep screenshots when a destination was requested
    if (Platform.environment['ARCOD_SHOTS'] == null) await tmp.delete(recursive: true);
  });

  Future<void> settle(WidgetTester tester, {int ms = 600}) async {
    // Real I/O (sockets, files) only progresses outside the fake-async zone, while the
    // continuations of those futures run inside it, so alternate: let I/O run, then pump.
    final rounds = (ms / 80).ceil().clamp(3, 80);
    for (var i = 0; i < rounds; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 80)));
      await tester.pump(const Duration(milliseconds: 40));
    }
    await tester.pump(const Duration(milliseconds: 300));
  }

  Future<void> snap(WidgetTester tester, String name) async {
    await tester.runAsync(() async {
      final render = boundary.currentContext!.findRenderObject()! as RenderRepaintBoundary;
      final image = await render.toImage(pixelRatio: 1);
      final data = await image.toByteData(format: ui.ImageByteFormat.png);
      await File('${shots.path}/$name.png').writeAsBytes(data!.buffer.asUint8List());
    });
  }

  Future<void> boot(WidgetTester tester, {bool signedIn = true, String theme = 'dark'}) async {
    SharedPreferences.setMockInitialValues({'themeName': theme, 'animatedBackground': false, 'downloadDir': '${tmp.path}/music', 'lyricsMode': 'off'});
    final prefs = await SharedPreferences.getInstance();
    library = (await tester.runAsync(() => LibraryStore.open(Directory('${tmp.path}/state_${DateTime.now().microsecondsSinceEpoch}'))))!;
    final auth = FakeAuthBackend();
    if (!signedIn) await auth.signOut();
    HttpOverrides.global = null; // allow real loopback HTTP for the stub
    tester.view.physicalSize = const Size(1280, 840);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(RepaintBoundary(
      key: boundary,
      child: ProviderScope(
        overrides: [
          sharedPrefsProvider.overrideWithValue(prefs),
          libraryStoreProvider.overrideWithValue(library),
          authBackendProvider.overrideWithValue(auth),
          apiProvider.overrideWith((ref) => ArcodApi(
                tokenProvider: ({bool forceRefresh = false}) async => 'test-token',
                country: () => '',
                baseUrl: stub.base,
              )),
          audioDioProvider.overrideWithValue(Dio(BaseOptions(headers: {'User-Agent': 'ArcodDesktop/0.1.0'}))),
          countriesProvider.overrideWith((ref) async => const ['FR', 'US', 'GB']),
        ],
        child: const ArcodApp(),
      ),
    ));
    await settle(tester);
  }

  Future<void> shutdown(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(milliseconds: 100));
    // dart:io's keep-alive timers were created in the fake-async zone; let them fire.
    await tester.pump(const Duration(seconds: 20));
  }

  testWidgets('login screen renders and validates input', (tester) async {
    await boot(tester, signedIn: false);
    expect(find.text('Welcome back'), findsOneWidget);
    await snap(tester, '00_login');
    await tester.tap(find.text('Sign in').last);
    await tester.pump();
    expect(find.textContaining('accept the Terms'), findsOneWidget);
    await tester.tap(find.text('Create an account'));
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.text('Create your account'), findsOneWidget);
    await snap(tester, '00_signup');
    await shutdown(tester);
  });

  testWidgets('search → results → album → download → queue → settings', (tester) async {
    await boot(tester);
    expect(find.text('Find your music'), findsOneWidget);
    await snap(tester, '01_home');

    await tester.enterText(find.byType(TextField).first, 'midnight');
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await settle(tester, ms: 1200);
    await settle(tester, ms: 800); // let cover images arrive
    expect(stub.lastSearchQuery, 'midnight');
    expect(find.text('Midnight Signals (Deluxe)'), findsWidgets);
    await snap(tester, '02_results_albums');

    await tester.tap(find.textContaining('Tracks').first);
    await settle(tester);
    expect(find.text('Track title number 1'), findsOneWidget);
    await snap(tester, '03_results_tracks');

    await tester.tap(find.textContaining('Artists').first);
    await settle(tester, ms: 800);
    expect(find.text('Aurora Nights'), findsWidgets);
    await snap(tester, '04_results_artists');

    await tester.tap(find.textContaining('Albums').first);
    await settle(tester);
    await tester.tap(find.text('Midnight Signals (Deluxe)').first);
    await settle(tester, ms: 1200);
    await settle(tester, ms: 600);
    expect(find.text('Download album'), findsOneWidget);
    expect(find.text('Disc 2'), findsOneWidget);
    await snap(tester, '05_album');

    await tester.tap(find.text('Download album'));
    await settle(tester, ms: 1500);
    expect(find.textContaining('Queued'), findsWidgets);
    await snap(tester, '06_album_queued');

    await tester.tap(find.text('Downloads').first);
    await settle(tester, ms: 700);
    await snap(tester, '07_downloads_running');
    final manager = ProviderScope.containerOf(tester.element(find.byType(ArcodApp))).read(downloadManagerProvider);
    for (var i = 0; i < 80 && manager.busy; i++) {
      await settle(tester, ms: 400);
    }
    expect(manager.busy, isFalse, reason: 'album download should finish');
    await settle(tester, ms: 800);
    await tester.tap(find.byIcon(Icons.expand_more_rounded).first);
    await settle(tester);
    await snap(tester, '08_downloads_done');
    final flacs = Directory('${tmp.path}/music').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('.flac')).toList();
    expect(flacs, isNotEmpty);

    await tester.tap(find.text('History'));
    await settle(tester);
    await snap(tester, '09_history');

    await tester.tap(find.text('Settings').first);
    await settle(tester, ms: 700);
    expect(find.text('Folders & file names'), findsOneWidget);
    await snap(tester, '10_settings_top');
    await tester.drag(find.byType(Scrollable).first, const Offset(0, -900));
    await settle(tester);
    await snap(tester, '11_settings_mid');
    await tester.drag(find.byType(Scrollable).first, const Offset(0, -1200));
    await settle(tester);
    await snap(tester, '12_settings_bottom');
    await shutdown(tester);
  });

  for (final theme in ['purple', 'light']) {
    testWidgets('theme $theme renders results', (tester) async {
      await boot(tester, theme: theme);
      await tester.enterText(find.byType(TextField).first, 'x');
      await tester.testTextInput.receiveAction(TextInputAction.search);
      await settle(tester, ms: 1200);
      await settle(tester, ms: 800);
      await snap(tester, '20_theme_$theme');
      await shutdown(tester);
    });
  }
}
