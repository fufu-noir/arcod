import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'package:window_manager/window_manager.dart';

import 'app/app.dart';
import 'app/providers.dart';
import 'core/auth/auth_backend.dart';
import 'core/config.dart';
import 'core/download/library_store.dart';
import 'core/supabase_public.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  // The dev stub build (kDevFakeAuth) skips window_manager so it can run under a bare X server.
  if (!kDevFakeAuth && (Platform.isWindows || Platform.isLinux || Platform.isMacOS)) {
    await windowManager.ensureInitialized();
    const options = WindowOptions(
      size: Size(1280, 840),
      minimumSize: Size(980, 640),
      center: true,
      title: 'Arcod Desktop',
      titleBarStyle: TitleBarStyle.normal,
    );
    await windowManager.waitUntilReadyToShow(options, () async {
      await windowManager.show();
      await windowManager.focus();
    });
  }

  final prefs = await SharedPreferences.getInstance();
  final support = await getApplicationSupportDirectory();
  final library = await LibraryStore.open(Directory(p.join(support.path, 'state')));

  final AuthBackend auth;
  if (kDevFakeAuth) {
    auth = FakeAuthBackend();
  } else {
    await Supabase.initialize(url: kSupabaseUrl, publishableKey: kSupabaseAnonKey);
    auth = SupabaseAuthBackend();
  }

  runApp(ProviderScope(
    overrides: [
      sharedPrefsProvider.overrideWithValue(prefs),
      libraryStoreProvider.overrideWithValue(library),
      authBackendProvider.overrideWithValue(auth),
    ],
    child: const ArcodApp(),
  ));
}
