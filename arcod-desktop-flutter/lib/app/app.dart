import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/api/api_client.dart';
import '../core/config.dart';
import '../core/platform.dart';
import '../core/theme/app_theme.dart';
import '../core/version.dart';
import '../features/login_screen.dart';
import '../widgets/background.dart';
import '../widgets/common.dart';
import 'providers.dart';
import 'shell.dart';

/// Lets the mouse drag-scroll like touch (handy on laptops) in addition to the wheel.
class _AppScrollBehavior extends MaterialScrollBehavior {
  @override
  Set<PointerDeviceKind> get dragDevices => {PointerDeviceKind.mouse, PointerDeviceKind.touch, PointerDeviceKind.trackpad, PointerDeviceKind.stylus};
}

class ArcodApp extends ConsumerWidget {
  const ArcodApp({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final palette = ref.watch(paletteProvider);
    return MaterialApp(
      title: 'Arcod Desktop',
      debugShowCheckedModeBanner: false,
      theme: buildTheme(palette),
      scrollBehavior: _AppScrollBehavior(),
      home: const _Gate(),
    );
  }
}

/// Decides what to show: server policy → sign-in → app.
class _Gate extends ConsumerWidget {
  const _Gate();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final policy = ref.watch(policyProvider);
    return policy.when(
      loading: () => const _Splash(),
      error: (e, _) => _Blocked(
        icon: Icons.cloud_off_rounded,
        title: 'Can’t reach Arcod',
        message: e is ApiException ? e.message : 'Check your internet connection and try again.',
        onRetry: () => ref.invalidate(policyProvider),
      ),
      data: (p) {
        if (!p.enabled) {
          return _Blocked(
            icon: Icons.construction_rounded,
            title: 'Arcod Desktop is unavailable',
            message: p.message.isEmpty ? 'Please try again in a little while.' : p.message,
            onRetry: () => ref.invalidate(policyProvider),
          );
        }
        if (compareVersions(kAppVersion, p.minVersion) < 0) {
          return _Blocked(
            icon: Icons.system_update_alt_rounded,
            title: 'Update required',
            message: 'This version ($kAppVersion) is too old. Please install version ${p.minVersion} or newer.',
            actionLabel: 'Open arcod.xyz',
            onAction: () => openWeb(kWebBase),
            onRetry: () => ref.invalidate(policyProvider),
          );
        }
        return ref.watch(signedInProvider) ? const HomeShell() : const LoginScreen();
      },
    );
  }
}

class _Splash extends ConsumerWidget {
  const _Splash();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cs = Theme.of(context).colorScheme;
    return Scaffold(
      body: Stack(children: [
        Positioned.fill(child: FuturisticBackground(palette: ref.watch(paletteProvider), animated: false)),
        Center(child: Column(mainAxisSize: MainAxisSize.min, children: [
          Text('ARCOD', style: TextStyle(fontFamily: 'Meub', fontSize: 34, color: cs.onSurface)),
          const SizedBox(height: 22),
          const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2.4)),
        ])),
      ]),
    );
  }
}

class _Blocked extends ConsumerWidget {
  const _Blocked({required this.icon, required this.title, required this.message, required this.onRetry, this.actionLabel, this.onAction});
  final IconData icon;
  final String title;
  final String message;
  final VoidCallback onRetry;
  final String? actionLabel;
  final VoidCallback? onAction;

  @override
  Widget build(BuildContext context, WidgetRef ref) => Scaffold(
        body: Stack(children: [
          Positioned.fill(child: FuturisticBackground(palette: ref.watch(paletteProvider), animated: false)),
          Center(
            child: Glass(
              padding: const EdgeInsets.all(34),
              radius: 22,
              alpha: 0.9,
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 380),
                child: EmptyState(
                  icon: icon,
                  title: title,
                  message: message,
                  action: Wrap(spacing: 10, children: [
                    if (actionLabel != null) FilledButton(onPressed: onAction, child: Text(actionLabel!)),
                    OutlinedButton.icon(onPressed: onRetry, icon: const Icon(Icons.refresh_rounded, size: 18), label: const Text('Try again')),
                  ]),
                ),
              ),
            ),
          ),
        ]),
      );
}
