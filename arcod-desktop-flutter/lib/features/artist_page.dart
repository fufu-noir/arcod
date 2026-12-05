import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../app/providers.dart';
import '../app/routes.dart';
import '../core/api/api_client.dart';
import '../core/api/models.dart';
import '../widgets/cards.dart';
import '../widgets/common.dart';

const _tabs = [
  ('album', 'Albums'),
  ('epSingle', 'Singles & EPs'),
  ('live', 'Live'),
  ('compilation', 'Compilations'),
];

class ArtistPage extends ConsumerStatefulWidget {
  const ArtistPage({super.key, required this.args});
  final ArtistArgs args;

  @override
  ConsumerState<ArtistPage> createState() => _ArtistPageState();
}

class _ArtistPageState extends ConsumerState<ArtistPage> {
  int _tab = 0;
  bool _bioOpen = false;

  AlbumKey get _key => (id: widget.args.id, source: widget.args.source);

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final async = ref.watch(artistProvider(_key));
    final artist = async.asData?.value;
    final name = (artist?.name.isNotEmpty ?? false) ? artist!.name : widget.args.name;
    final image = artist?.imageUrl ?? widget.args.imageUrl;

    return PageBody(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(32, 0, 32, 0),
        child: Column(children: [
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton.icon(onPressed: () => Navigator.of(context).maybePop(), icon: const Icon(Icons.arrow_back_rounded, size: 18), label: const Text('Back')),
          ),
          Padding(
            padding: const EdgeInsets.only(bottom: 18),
            child: Row(crossAxisAlignment: CrossAxisAlignment.center, children: [
              SizedBox(width: 120, height: 120, child: ClipOval(child: CoverImage(url: image, radius: 0, cacheWidth: 360, icon: Icons.person_rounded))),
              const SizedBox(width: 24),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(name.isEmpty ? 'Artist' : name, maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 32, fontWeight: FontWeight.w800)),
                  if (async.isLoading && artist == null) const Padding(padding: EdgeInsets.only(top: 8), child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))),
                  if (artist != null && artist.biography.trim().isNotEmpty) ...[
                    const SizedBox(height: 8),
                    GestureDetector(
                      onTap: () => setState(() => _bioOpen = !_bioOpen),
                      child: Text(
                        _plain(artist.biography),
                        maxLines: _bioOpen ? 40 : 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(color: cs.onSurfaceVariant, height: 1.45, fontSize: 13.5),
                      ),
                    ),
                  ],
                ]),
              ),
            ]),
          ),
          if (async.hasError && artist == null)
            Expanded(child: ErrorState(message: async.error is ApiException ? (async.error as ApiException).message : 'Could not load this artist.', onRetry: () => ref.invalidate(artistProvider(_key))))
          else ...[
            Row(children: [
              for (var i = 0; i < _tabs.length; i++) ...[
                _Chip(label: _tabs[i].$2, selected: _tab == i, onTap: () => setState(() => _tab = i)),
                const SizedBox(width: 8),
              ],
            ]),
            const SizedBox(height: 14),
            Expanded(
              child: IndexedStack(index: _tab, children: [
                for (final t in _tabs) _ReleaseTab(key: ValueKey('${widget.args.id}-${t.$1}'), artistId: widget.args.id, type: t.$1, source: widget.args.source, artistName: name, active: _tabs[_tab].$1 == t.$1),
              ]),
            ),
          ],
        ]),
      ),
    );
  }

  static String _plain(String html) => html.replaceAll(RegExp(r'<[^>]*>'), ' ').replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll(RegExp(r'\s+'), ' ').trim();
}

class _Chip extends StatelessWidget {
  const _Chip({required this.label, required this.selected, required this.onTap});
  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return GestureDetector(
      onTap: onTap,
      child: MouseRegion(
        cursor: SystemMouseCursors.click,
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 140),
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
          decoration: BoxDecoration(color: selected ? cs.primary : cs.surface.withValues(alpha: 0.8), borderRadius: BorderRadius.circular(20), border: Border.all(color: selected ? cs.primary : cs.outline)),
          child: Text(label, style: TextStyle(fontWeight: FontWeight.w600, fontSize: 13, color: selected ? cs.onPrimary : cs.onSurface)),
        ),
      ),
    );
  }
}

class _ReleaseTab extends ConsumerStatefulWidget {
  const _ReleaseTab({super.key, required this.artistId, required this.type, required this.source, required this.artistName, required this.active});
  final String artistId;
  final String type;
  final MusicSource source;
  final String artistName;
  final bool active;

  @override
  ConsumerState<_ReleaseTab> createState() => _ReleaseTabState();
}

class _ReleaseTabState extends ConsumerState<_ReleaseTab> {
  static const _pageSize = 24;
  final _scroll = ScrollController();
  final List<Album> _items = [];
  bool _loading = false;
  bool _hasMore = true;
  bool _loadedOnce = false;
  String? _error;
  bool _bulk = false;

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_check);
    if (widget.active) _load();
  }

  @override
  void didUpdateWidget(_ReleaseTab old) {
    super.didUpdateWidget(old);
    if (widget.active && !_loadedOnce && !_loading) _load();
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  void _check() {
    if (!_scroll.hasClients || _loading || !_hasMore) return;
    if (_scroll.position.maxScrollExtent - _scroll.position.pixels < 600) _load();
  }

  Future<void> _load() async {
    if (_loading || !_hasMore) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final page = await ref.read(apiProvider).artistReleases(widget.artistId, type: widget.type, offset: _items.length, limit: _pageSize, source: widget.source, fallbackArtist: widget.artistName);
      if (!mounted) return;
      final known = _items.map((a) => a.id).toSet();
      final fresh = page.items.where((a) => !known.contains(a.id)).toList();
      setState(() {
        _items.addAll(fresh);
        _hasMore = page.hasMore && fresh.isNotEmpty;
        _loadedOnce = true;
      });
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } finally {
      if (mounted) {
        setState(() => _loading = false);
        WidgetsBinding.instance.addPostFrameCallback((_) => _check());
      }
    }
  }

  Future<void> _downloadAll() async {
    final list = _items.where((a) => a.streamable).toList();
    if (list.isEmpty) return;
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Download everything shown?'),
        content: Text('This queues ${list.length} releases${_hasMore ? ' (only the ones already loaded — scroll to load more first)' : ''}. Each one counts towards your download limits.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('Queue them')),
        ],
      ),
    );
    if (ok != true || !mounted) return;

    // Capture everything we need: this tab may be closed while the loop runs.
    final api = ref.read(apiProvider);
    final manager = ref.read(downloadManagerProvider);
    final messenger = ScaffoldMessenger.maybeOf(context);
    setState(() => _bulk = true);
    var queued = 0;
    String? stopped;
    for (final a in list) {
      try {
        final full = await api.album(a.id, source: a.source);
        if (full.tracks.isNotEmpty) {
          manager.enqueueAlbum(full);
          queued++;
        }
        await Future<void>.delayed(const Duration(milliseconds: 350));
      } on ApiException catch (e) {
        stopped = e.message;
        break;
      }
    }
    if (mounted) setState(() => _bulk = false);
    messenger?.showSnackBar(SnackBar(content: Text(stopped == null ? 'Queued $queued releases.' : 'Queued $queued releases, then stopped: $stopped')));
  }

  @override
  Widget build(BuildContext context) {
    if (!_loadedOnce && _loading) return const Center(child: CircularProgressIndicator());
    if (_error != null && _items.isEmpty) return ErrorState(message: _error!, onRetry: _load);
    if (_loadedOnce && _items.isEmpty) return const EmptyState(icon: Icons.album_outlined, title: 'Nothing here', message: 'This artist has no releases in this category.');
    return Column(children: [
      Align(
        alignment: Alignment.centerRight,
        child: Padding(
          padding: const EdgeInsets.only(bottom: 10),
          child: OutlinedButton.icon(
            onPressed: _bulk || _items.isEmpty ? null : _downloadAll,
            icon: _bulk ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.download_for_offline_rounded, size: 18),
            label: Text(_bulk ? 'Queuing…' : 'Download all (${_items.length})'),
          ),
        ),
      ),
      Expanded(
        child: Scrollbar(
          controller: _scroll,
          child: CustomScrollView(controller: _scroll, slivers: [
            SliverGrid.builder(
              gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(maxCrossAxisExtent: 210, mainAxisExtent: 282, crossAxisSpacing: 18, mainAxisSpacing: 18),
              itemCount: _items.length,
              itemBuilder: (context, i) => AlbumCard(album: _items[i]),
            ),
            SliverToBoxAdapter(child: Padding(padding: const EdgeInsets.all(28), child: Center(child: _loading ? const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2)) : const SizedBox.shrink()))),
          ]),
        ),
      ),
    ]);
  }
}
