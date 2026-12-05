import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/download/download_manager.dart';
import '../widgets/background.dart';
import '../widgets/common.dart';
import 'providers.dart';
import 'routes.dart';

/// Signed-in frame: animated backdrop, pill navigation, nested navigator, download status bar.
class HomeShell extends ConsumerStatefulWidget {
  const HomeShell({super.key});

  @override
  ConsumerState<HomeShell> createState() => _HomeShellState();
}

class _TabObserver extends NavigatorObserver {
  _TabObserver(this.tab);
  final ValueNotifier<String> tab;

  static const _roots = {Routes.search, Routes.downloads, Routes.settings};

  void _sync(Route<dynamic>? route) {
    final name = route?.settings.name;
    if (name != null && _roots.contains(name)) {
      // Defer: observers fire during navigation, mid-build.
      WidgetsBinding.instance.addPostFrameCallback((_) => tab.value = name);
    }
  }

  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) => _sync(route);
  @override
  void didReplace({Route<dynamic>? newRoute, Route<dynamic>? oldRoute}) => _sync(newRoute);
  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) => _sync(previousRoute);
  @override
  void didRemove(Route<dynamic> route, Route<dynamic>? previousRoute) => _sync(previousRoute);
}

class _HomeShellState extends ConsumerState<HomeShell> {
  final _navKey = GlobalKey<NavigatorState>();
  final _tab = ValueNotifier<String>(Routes.search);
  late final _observer = _TabObserver(_tab);

  @override
  void dispose() {
    _tab.dispose();
    super.dispose();
  }

  void _goto(String route) {
    final nav = _navKey.currentState;
    if (nav == null) return;
    if (_tab.value == route && !nav.canPop()) return;
    nav.pushNamedAndRemoveUntil(route, (r) => false);
  }

  @override
  Widget build(BuildContext context) {
    final palette = ref.watch(paletteProvider);
    final animated = ref.watch(settingsProvider.select((s) => s.animatedBackground));
    final manager = ref.watch(downloadManagerProvider);

    return Scaffold(
      body: Stack(children: [
        Positioned.fill(child: FuturisticBackground(palette: palette, animated: animated)),
        Column(children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 16, 20, 6),
            child: Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 1240),
                child: ValueListenableBuilder<String>(
                  valueListenable: _tab,
                  builder: (_, current, _) => _NavPill(current: current, manager: manager, onSelect: _goto),
                ),
              ),
            ),
          ),
          Expanded(
            child: Navigator(
              key: _navKey,
              initialRoute: Routes.search,
              onGenerateRoute: onGenerateShellRoute,
              observers: [_observer],
            ),
          ),
          _StatusBar(manager: manager, onOpen: () => _goto(Routes.downloads)),
        ]),
      ]),
    );
  }
}

class _NavPill extends ConsumerWidget {
  const _NavPill({required this.current, required this.manager, required this.onSelect});
  final String current;
  final DownloadManager manager;
  final ValueChanged<String> onSelect;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cs = Theme.of(context).colorScheme;
    return Container(
      height: 54,
      padding: const EdgeInsets.symmetric(horizontal: 22),
      decoration: BoxDecoration(
        color: cs.surface.withValues(alpha: 0.78),
        borderRadius: BorderRadius.circular(27),
        border: Border.all(color: cs.outline),
        boxShadow: [BoxShadow(color: Colors.black.withValues(alpha: 0.28), blurRadius: 24, offset: const Offset(0, 6))],
      ),
      child: Row(children: [
        Text('ARCOD', style: TextStyle(fontFamily: 'Meub', fontSize: 16, color: cs.onSurface, letterSpacing: 0.5)),
        const SizedBox(width: 8),
        Text('Desktop', style: TextStyle(fontSize: 11, color: cs.onSurfaceVariant, fontWeight: FontWeight.w600, letterSpacing: 1.5)),
        const Spacer(),
        _NavItem(icon: Icons.search_rounded, label: 'Search', selected: current == Routes.search, onTap: () => onSelect(Routes.search)),
        const SizedBox(width: 4),
        ListenableBuilder(
          listenable: manager,
          builder: (_, _) {
            final active = manager.tasks.where((t) => !t.finished).length;
            return _NavItem(icon: Icons.download_rounded, label: 'Downloads', badge: active > 0 ? '$active' : null, selected: current == Routes.downloads, onTap: () => onSelect(Routes.downloads));
          },
        ),
        const SizedBox(width: 4),
        _NavItem(icon: Icons.settings_rounded, label: 'Settings', selected: current == Routes.settings, onTap: () => onSelect(Routes.settings)),
        const Spacer(),
        Tooltip(
          message: 'Sign out',
          child: IconButton(
            icon: const Icon(Icons.logout_rounded, size: 20),
            onPressed: () async {
              if (manager.busy) {
                final ok = await showDialog<bool>(
                  context: context,
                  builder: (context) => AlertDialog(
                    title: const Text('Sign out?'),
                    content: const Text('Downloads in progress will be cancelled.'),
                    actions: [
                      TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Stay')),
                      FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('Sign out')),
                    ],
                  ),
                );
                if (ok != true) return;
                for (final t in List.of(manager.tasks)) {
                  manager.cancelTask(t);
                }
              }
              await ref.read(authBackendProvider).signOut();
            },
          ),
        ),
      ]),
    );
  }
}

class _NavItem extends StatelessWidget {
  const _NavItem({required this.icon, required this.label, required this.selected, required this.onTap, this.badge});
  final IconData icon;
  final String label;
  final bool selected;
  final VoidCallback onTap;
  final String? badge;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Hover(
      builder: (_, hover) => GestureDetector(
        onTap: onTap,
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 140),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
          decoration: BoxDecoration(
            color: selected ? cs.primary.withValues(alpha: 0.18) : (hover ? cs.tertiary.withValues(alpha: 0.14) : Colors.transparent),
            borderRadius: BorderRadius.circular(18),
          ),
          child: Row(mainAxisSize: MainAxisSize.min, children: [
            Icon(icon, size: 18, color: selected ? cs.primary : cs.onSurface),
            const SizedBox(width: 8),
            Text(label, style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: selected ? cs.primary : cs.onSurface)),
            if (badge != null) ...[
              const SizedBox(width: 8),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                decoration: BoxDecoration(color: cs.primary, borderRadius: BorderRadius.circular(9)),
                child: Text(badge!, style: TextStyle(fontSize: 11, fontWeight: FontWeight.w700, color: cs.onPrimary)),
              ),
            ],
          ]),
        ),
      ),
    );
  }
}

class _StatusBar extends StatelessWidget {
  const _StatusBar({required this.manager, required this.onOpen});
  final DownloadManager manager;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
        listenable: manager,
        builder: (context, _) {
          final cs = Theme.of(context).colorScheme;
          final active = manager.tasks.where((t) => !t.finished).toList();
          if (active.isEmpty) return const SizedBox(height: 10);
          final total = active.fold<int>(0, (a, t) => a + t.count);
          final done = active.fold<int>(0, (a, t) => a + t.completed);
          final progress = active.fold<double>(0, (a, t) => a + t.progress * t.count) / (total == 0 ? 1 : total);
          final current = active.expand((t) => t.jobs).where((j) => j.status == JobStatus.running).toList();
          final label = current.isEmpty ? 'Waiting…' : current.first.track.displayTitle;
          return Padding(
            padding: const EdgeInsets.fromLTRB(20, 4, 20, 14),
            child: Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 760),
                child: Hover(
                  builder: (_, hover) => GestureDetector(
                    onTap: onOpen,
                    child: Container(
                      padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
                      decoration: BoxDecoration(
                        color: cs.surface.withValues(alpha: 0.92),
                        borderRadius: BorderRadius.circular(16),
                        border: Border.all(color: hover ? cs.primary.withValues(alpha: 0.6) : cs.outline),
                        boxShadow: [BoxShadow(color: Colors.black.withValues(alpha: 0.3), blurRadius: 20, offset: const Offset(0, 6))],
                      ),
                      child: Column(mainAxisSize: MainAxisSize.min, children: [
                        Row(children: [
                          const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
                          const SizedBox(width: 12),
                          Expanded(child: Text(label, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13))),
                          Text('$done / $total tracks · ${(progress * 100).floor()}%', style: TextStyle(color: cs.onSurfaceVariant, fontSize: 12.5)),
                        ]),
                        const SizedBox(height: 8),
                        ClipRRect(borderRadius: BorderRadius.circular(4), child: LinearProgressIndicator(value: progress <= 0 ? null : progress, minHeight: 5)),
                      ]),
                    ),
                  ),
                ),
              ),
            ),
          );
        },
      );
}
