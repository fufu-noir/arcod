import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../app/actions.dart';
import '../app/providers.dart';
import '../app/routes.dart';
import '../core/api/api_client.dart';
import '../core/api/models.dart';
import '../core/links.dart';
import '../widgets/cards.dart';
import '../widgets/common.dart';
import '../widgets/track_tile.dart';

class SearchPage extends ConsumerStatefulWidget {
  const SearchPage({super.key});

  @override
  ConsumerState<SearchPage> createState() => _SearchPageState();
}

class _SearchPageState extends ConsumerState<SearchPage> {
  final _controller = TextEditingController();
  final _focus = FocusNode();
  bool _resolving = false;

  @override
  void initState() {
    super.initState();
    _controller.text = ref.read(searchProvider).query;
  }

  @override
  void dispose() {
    _controller.dispose();
    _focus.dispose();
    super.dispose();
  }

  Future<void> _submit(String text) async {
    final value = text.trim();
    if (value.isEmpty) return;
    final link = parseCatalogLink(value);
    if (link == null) {
      await ref.read(searchProvider.notifier).search(value);
      return;
    }
    setState(() => _resolving = true);
    try {
      final nav = Navigator.of(context);
      switch (link.type) {
        case LinkType.album:
          nav.pushNamed(Routes.album, arguments: AlbumArgs(link.id, link.source));
        case LinkType.artist:
          nav.pushNamed(Routes.artist, arguments: ArtistArgs(link.id, link.source));
        case LinkType.playlist:
          if (link.source == MusicSource.tidal) {
            toast(context, 'Tidal playlists are not supported yet.', error: true);
          } else {
            nav.pushNamed(Routes.playlist, arguments: PlaylistArgs(link.id));
          }
        case LinkType.track:
          final track = await ref.read(apiProvider).track(link.id, source: link.source);
          if (!mounted) return;
          final album = track.album;
          if (album != null && album.id.isNotEmpty) {
            nav.pushNamed(Routes.album, arguments: AlbumArgs(album.id, track.source, preview: album, highlightTrackId: track.id));
          } else {
            UiActions(context, ref).downloadTrack(track);
          }
      }
    } on ApiException catch (e) {
      if (mounted) toast(context, e.message, error: true);
    } finally {
      if (mounted) setState(() => _resolving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final state = ref.watch(searchProvider);
    final hideExplicit = ref.watch(settingsProvider.select((s) => s.hideExplicit));
    final policy = ref.watch(policyProvider).asData?.value;
    final tidalAvailable = policy?.tidal ?? false;

    final albums = hideExplicit ? state.albums.where((a) => !a.explicit).toList() : state.albums;
    final tracks = hideExplicit ? state.tracks.where((t) => !t.explicit).toList() : state.tracks;

    return PageBody(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(32, 8, 32, 0),
        child: Column(children: [
          const SizedBox(height: 8),
          Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 780),
              child: Row(children: [
                Expanded(
                  child: TextField(
                    controller: _controller,
                    focusNode: _focus,
                    autofocus: true,
                    textInputAction: TextInputAction.search,
                    onSubmitted: _submit,
                    style: const TextStyle(fontSize: 15),
                    decoration: InputDecoration(
                      hintText: 'Search albums, tracks, artists or paste a Qobuz / Tidal link',
                      prefixIcon: const Icon(Icons.search_rounded),
                      suffixIcon: _resolving
                          ? const Padding(padding: EdgeInsets.all(14), child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)))
                          : ValueListenableBuilder(
                              valueListenable: _controller,
                              builder: (_, v, _) => v.text.isEmpty
                                  ? const SizedBox.shrink()
                                  : IconButton(
                                      tooltip: 'Clear',
                                      icon: const Icon(Icons.close_rounded, size: 18),
                                      onPressed: () {
                                        _controller.clear();
                                        _focus.requestFocus();
                                      },
                                    ),
                            ),
                      border: OutlineInputBorder(borderRadius: BorderRadius.circular(28), borderSide: BorderSide(color: cs.outline)),
                      enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(28), borderSide: BorderSide(color: cs.outline)),
                      focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(28), borderSide: BorderSide(color: cs.primary, width: 2)),
                    ),
                  ),
                ),
                if (tidalAvailable) ...[
                  const SizedBox(width: 12),
                  SegmentedButton<MusicSource>(
                    showSelectedIcon: false,
                    style: SegmentedButton.styleFrom(
                      backgroundColor: cs.surface.withValues(alpha: 0.85),
                      selectedBackgroundColor: cs.primary,
                      selectedForegroundColor: cs.onPrimary,
                      side: BorderSide(color: cs.outline),
                    ),
                    segments: const [
                      ButtonSegment(value: MusicSource.qobuz, label: Text('Qobuz')),
                      ButtonSegment(value: MusicSource.tidal, label: Text('Tidal')),
                    ],
                    selected: {state.source},
                    onSelectionChanged: (s) => ref.read(searchProvider.notifier).setSource(s.first),
                  ),
                ],
              ]),
            ),
          ),
          const SizedBox(height: 18),
          if (state.searched && !state.loading && state.error == null)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                _TabChip(label: 'Albums', count: state.totals['albums'] ?? 0, selected: state.tab == 0, onTap: () => ref.read(searchProvider.notifier).setTab(0)),
                const SizedBox(width: 8),
                _TabChip(label: 'Tracks', count: state.totals['tracks'] ?? 0, selected: state.tab == 1, onTap: () => ref.read(searchProvider.notifier).setTab(1)),
                const SizedBox(width: 8),
                _TabChip(label: 'Artists', count: state.totals['artists'] ?? 0, selected: state.tab == 2, onTap: () => ref.read(searchProvider.notifier).setTab(2)),
              ]),
            ),
          Expanded(child: _body(context, state, albums, tracks)),
        ]),
      ),
    );
  }

  Widget _body(BuildContext context, SearchState state, List<Album> albums, List<Track> tracks) {
    final notifier = ref.read(searchProvider.notifier);
    if (state.loading) return const Center(child: CircularProgressIndicator());
    if (state.error != null) return ErrorState(message: state.error!, onRetry: () => notifier.search(state.query));
    if (!state.searched) return const _Hero();

    switch (state.tab) {
      case 1:
        if (tracks.isEmpty) return const EmptyState(icon: Icons.music_off_rounded, title: 'No tracks found', message: 'Try different keywords.');
        return _InfiniteList(
          key: ValueKey('tracks-${state.query}-${state.source}'),
          itemCount: tracks.length,
          hasMore: state.tracks.length < (state.totals['tracks'] ?? 0),
          loadingMore: state.loadingMore.contains('tracks'),
          onNearEnd: () => notifier.loadMore('tracks'),
          itemBuilder: (context, i) {
            final t = tracks[i];
            final ui = UiActions(context, ref);
            return TrackTile(
              track: t,
              showCover: true,
              showAlbum: true,
              onDownload: () => ui.downloadTrack(t),
              onTap: t.album != null && t.album!.id.isNotEmpty ? () => ui.openAlbum(t.album!, highlight: t.id) : null,
            );
          },
        );
      case 2:
        if (state.artists.isEmpty) return const EmptyState(icon: Icons.person_off_rounded, title: 'No artists found', message: 'Try different keywords.');
        return _InfiniteGrid(
          key: ValueKey('artists-${state.query}-${state.source}'),
          itemCount: state.artists.length,
          maxExtent: 190,
          mainAxisExtent: 235,
          hasMore: state.artists.length < (state.totals['artists'] ?? 0),
          loadingMore: state.loadingMore.contains('artists'),
          onNearEnd: () => notifier.loadMore('artists'),
          itemBuilder: (context, i) => ArtistCard(artist: state.artists[i]),
        );
      default:
        if (albums.isEmpty) return const EmptyState(icon: Icons.album_outlined, title: 'No albums found', message: 'Try different keywords or check the Tracks and Artists tabs.');
        return _InfiniteGrid(
          key: ValueKey('albums-${state.query}-${state.source}'),
          itemCount: albums.length,
          maxExtent: 210,
          mainAxisExtent: 282,
          hasMore: state.albums.length < (state.totals['albums'] ?? 0),
          loadingMore: state.loadingMore.contains('albums'),
          onNearEnd: () => notifier.loadMore('albums'),
          itemBuilder: (context, i) => AlbumCard(album: albums[i]),
        );
    }
  }
}

class _Hero extends StatelessWidget {
  const _Hero();

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Center(
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        Icon(Icons.library_music_rounded, size: 54, color: cs.primary.withValues(alpha: 0.85)),
        const SizedBox(height: 18),
        const Text('Find your music', style: TextStyle(fontSize: 26, fontWeight: FontWeight.w700)),
        const SizedBox(height: 8),
        Text('Search the catalogue, or paste an album, track, artist or playlist link.\nEverything downloads straight to your computer.',
            textAlign: TextAlign.center, style: TextStyle(color: cs.onSurfaceVariant, height: 1.5)),
        const SizedBox(height: 60),
      ]),
    );
  }
}

class _TabChip extends StatelessWidget {
  const _TabChip({required this.label, required this.count, required this.selected, required this.onTap});
  final String label;
  final int count;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Hover(
      builder: (_, hover) => GestureDetector(
        onTap: onTap,
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 140),
          padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 9),
          decoration: BoxDecoration(
            color: selected ? cs.primary : (hover ? cs.surfaceContainerHighest : cs.surface.withValues(alpha: 0.8)),
            borderRadius: BorderRadius.circular(22),
            border: Border.all(color: selected ? cs.primary : cs.outline),
          ),
          child: Text('$label${count > 0 ? '  $count' : ''}', style: TextStyle(fontWeight: FontWeight.w600, fontSize: 13.5, color: selected ? cs.onPrimary : cs.onSurface)),
        ),
      ),
    );
  }
}

/// Grid that asks for more data when the user scrolls near the bottom.
class _InfiniteGrid extends StatefulWidget {
  const _InfiniteGrid({
    super.key,
    required this.itemCount,
    required this.itemBuilder,
    required this.maxExtent,
    required this.mainAxisExtent,
    required this.hasMore,
    required this.loadingMore,
    required this.onNearEnd,
  });
  final int itemCount;
  final IndexedWidgetBuilder itemBuilder;
  final double maxExtent;
  final double mainAxisExtent;
  final bool hasMore;
  final bool loadingMore;
  final VoidCallback onNearEnd;

  @override
  State<_InfiniteGrid> createState() => _InfiniteGridState();
}

class _InfiniteGridState extends State<_InfiniteGrid> {
  final _scroll = ScrollController();

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_check);
    WidgetsBinding.instance.addPostFrameCallback((_) => _check());
  }

  void _check() {
    if (!_scroll.hasClients || !widget.hasMore || widget.loadingMore) return;
    if (_scroll.position.maxScrollExtent - _scroll.position.pixels < 600) widget.onNearEnd();
  }

  @override
  void didUpdateWidget(_InfiniteGrid old) {
    super.didUpdateWidget(old);
    WidgetsBinding.instance.addPostFrameCallback((_) => _check());
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scrollbar(
        controller: _scroll,
        child: CustomScrollView(controller: _scroll, slivers: [
          SliverGrid.builder(
            gridDelegate: SliverGridDelegateWithMaxCrossAxisExtent(maxCrossAxisExtent: widget.maxExtent, mainAxisExtent: widget.mainAxisExtent, crossAxisSpacing: 18, mainAxisSpacing: 18),
            itemCount: widget.itemCount,
            itemBuilder: widget.itemBuilder,
          ),
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 28),
              child: Center(child: widget.loadingMore ? const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2)) : const SizedBox.shrink()),
            ),
          ),
        ]),
      );
}

class _InfiniteList extends StatefulWidget {
  const _InfiniteList({super.key, required this.itemCount, required this.itemBuilder, required this.hasMore, required this.loadingMore, required this.onNearEnd});
  final int itemCount;
  final IndexedWidgetBuilder itemBuilder;
  final bool hasMore;
  final bool loadingMore;
  final VoidCallback onNearEnd;

  @override
  State<_InfiniteList> createState() => _InfiniteListState();
}

class _InfiniteListState extends State<_InfiniteList> {
  final _scroll = ScrollController();

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_check);
    WidgetsBinding.instance.addPostFrameCallback((_) => _check());
  }

  void _check() {
    if (!_scroll.hasClients || !widget.hasMore || widget.loadingMore) return;
    if (_scroll.position.maxScrollExtent - _scroll.position.pixels < 600) widget.onNearEnd();
  }

  @override
  void didUpdateWidget(_InfiniteList old) {
    super.didUpdateWidget(old);
    WidgetsBinding.instance.addPostFrameCallback((_) => _check());
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scrollbar(
        controller: _scroll,
        child: ListView.builder(
          controller: _scroll,
          padding: const EdgeInsets.only(bottom: 28),
          itemCount: widget.itemCount + 1,
          itemBuilder: (context, i) => i < widget.itemCount
              ? widget.itemBuilder(context, i)
              : Padding(padding: const EdgeInsets.all(20), child: Center(child: widget.loadingMore ? const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2)) : const SizedBox.shrink())),
        ),
      );
}
