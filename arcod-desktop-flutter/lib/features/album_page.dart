import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../app/actions.dart';
import '../app/providers.dart';
import '../app/routes.dart';
import '../core/api/api_client.dart';
import '../core/api/models.dart';
import '../core/platform.dart';
import '../widgets/common.dart';
import '../widgets/track_tile.dart';

class AlbumPage extends ConsumerStatefulWidget {
  const AlbumPage({super.key, required this.args});
  final AlbumArgs args;

  @override
  ConsumerState<AlbumPage> createState() => _AlbumPageState();
}

class _AlbumPageState extends ConsumerState<AlbumPage> {
  final Set<String> _selected = {};

  AlbumKey get _key => (id: widget.args.id, source: widget.args.source);

  @override
  Widget build(BuildContext context) {
    final async = ref.watch(albumProvider(_key));
    final preview = widget.args.preview;
    return async.when(
      loading: () => _Frame(
        child: preview == null
            ? const Center(child: CircularProgressIndicator())
            : _Content(album: preview, loadingTracks: true, selected: _selected, onSelectionChanged: () => setState(() {}), highlight: widget.args.highlightTrackId),
      ),
      error: (e, _) => _Frame(
        child: ErrorState(
          message: e is ApiException ? e.message : 'Could not load this album.',
          onRetry: () => ref.invalidate(albumProvider(_key)),
        ),
      ),
      data: (album) => _Frame(
        child: _Content(album: album, loadingTracks: false, selected: _selected, onSelectionChanged: () => setState(() {}), highlight: widget.args.highlightTrackId),
      ),
    );
  }
}

class _Frame extends StatelessWidget {
  const _Frame({required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) => PageBody(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(32, 0, 32, 0),
          child: Column(children: [
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton.icon(onPressed: () => Navigator.of(context).maybePop(), icon: const Icon(Icons.arrow_back_rounded, size: 18), label: const Text('Back')),
            ),
            Expanded(child: child),
          ]),
        ),
      );
}

class _Content extends ConsumerWidget {
  const _Content({required this.album, required this.loadingTracks, required this.selected, required this.onSelectionChanged, this.highlight});
  final Album album;
  final bool loadingTracks;
  final Set<String> selected;
  final VoidCallback onSelectionChanged;
  final String? highlight;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cs = Theme.of(context).colorScheme;
    final ui = UiActions(context, ref);
    final tracks = album.tracks;
    final multiDisc = tracks.any((t) => t.mediaNumber > 1);
    final totalSeconds = album.duration > 0 ? album.duration : tracks.fold<int>(0, (a, t) => a + t.duration);
    final library = ref.watch(libraryStoreProvider);
    final downloadable = tracks.where((t) => t.streamable || t.source == MusicSource.tidal).toList();
    final allSelected = downloadable.isNotEmpty && downloadable.every((t) => selected.contains(t.id));

    final rows = <Widget>[];
    int? lastDisc;
    for (final t in tracks) {
      if (multiDisc && t.mediaNumber != lastDisc) {
        lastDisc = t.mediaNumber;
        rows.add(Padding(
          padding: const EdgeInsets.fromLTRB(12, 18, 12, 6),
          child: Row(children: [
            Icon(Icons.album_outlined, size: 16, color: cs.onSurfaceVariant),
            const SizedBox(width: 8),
            Text('Disc ${t.mediaNumber}', style: TextStyle(fontWeight: FontWeight.w700, color: cs.onSurfaceVariant)),
          ]),
        ));
      }
      rows.add(TrackTile(
        track: t,
        showNumber: true,
        highlight: highlight == t.id,
        checked: selected.contains(t.id),
        onChecked: (v) {
          v ? selected.add(t.id) : selected.remove(t.id);
          onSelectionChanged();
        },
        onDownload: () => ui.downloadTracks(album, [t]),
      ));
    }

    return Scrollbar(
      child: CustomScrollView(slivers: [
        SliverToBoxAdapter(
          child: Padding(
            padding: const EdgeInsets.only(bottom: 22),
            child: Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
              Container(
                width: 230,
                height: 230,
                decoration: BoxDecoration(borderRadius: BorderRadius.circular(14), boxShadow: [BoxShadow(color: Colors.black.withValues(alpha: 0.4), blurRadius: 30, offset: const Offset(0, 12))]),
                child: CoverImage(url: album.coverLarge.isNotEmpty ? album.coverLarge : album.coverSmall, radius: 14, cacheWidth: 700),
              ),
              const SizedBox(width: 28),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Wrap(spacing: 6, runSpacing: 6, children: [
                    if (album.hires) Tag('Hi-Res ${album.qualityLabel}', color: cs.primary, filled: true),
                    if (!album.hires) Tag(album.qualityLabel),
                    if (album.explicit) Tag('Explicit'),
                    if (album.source == MusicSource.tidal) Tag('Tidal', color: cs.tertiary),
                  ]),
                  const SizedBox(height: 10),
                  Text(album.displayTitle, maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 30, fontWeight: FontWeight.w800, height: 1.15)),
                  const SizedBox(height: 6),
                  Hover(
                    builder: (_, hover) => GestureDetector(
                      onTap: album.artistId.isEmpty ? null : () => ui.openArtist(album.artistId, album.source, name: album.artistName),
                      child: Text(album.artistName, style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600, color: cs.primary, decoration: hover && album.artistId.isNotEmpty ? TextDecoration.underline : null)),
                    ),
                  ),
                  const SizedBox(height: 8),
                  Text(
                    [
                      if (album.year.isNotEmpty) album.year,
                      if (tracks.isNotEmpty || album.tracksCount > 0) '${tracks.isNotEmpty ? tracks.length : album.tracksCount} tracks',
                      if (totalSeconds > 0) formatTotalDuration(totalSeconds),
                      if (album.genre.isNotEmpty) album.genre,
                      if (album.label.isNotEmpty) album.label,
                    ].join('  ·  '),
                    style: TextStyle(color: cs.onSurfaceVariant, fontSize: 13.5),
                  ),
                  const SizedBox(height: 18),
                  Wrap(spacing: 10, runSpacing: 10, children: [
                    FilledButton.icon(
                      onPressed: loadingTracks || downloadable.isEmpty ? null : () => ui.downloadAlbum(album),
                      icon: const Icon(Icons.download_rounded, size: 20),
                      label: const Text('Download album'),
                    ),
                    if (selected.isNotEmpty)
                      OutlinedButton.icon(
                        onPressed: () {
                          ui.downloadTracks(album, tracks.where((t) => selected.contains(t.id)).toList());
                          selected.clear();
                          onSelectionChanged();
                        },
                        icon: const Icon(Icons.checklist_rounded, size: 20),
                        label: Text('Download selected (${selected.length})'),
                      ),
                    ListenableBuilder(
                      listenable: library,
                      builder: (_, _) {
                        final have = tracks.map((t) => library.entry('${t.source.name}:${t.id}')).whereType<dynamic>().toList();
                        if (have.isEmpty) return const SizedBox.shrink();
                        return OutlinedButton.icon(
                          onPressed: () => revealInFolder(have.first.path as String),
                          icon: const Icon(Icons.folder_open_rounded, size: 20),
                          label: Text('Open folder (${have.length}/${tracks.length})'),
                        );
                      },
                    ),
                  ]),
                ]),
              ),
            ]),
          ),
        ),
        if (loadingTracks)
          const SliverToBoxAdapter(child: Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator())))
        else if (tracks.isEmpty)
          const SliverToBoxAdapter(child: Padding(padding: EdgeInsets.all(40), child: EmptyState(icon: Icons.music_off_rounded, title: 'No tracks available', message: 'This release has no listed tracks.')))
        else ...[
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(12, 0, 12, 4),
              child: Row(children: [
                Checkbox(
                  value: allSelected,
                  onChanged: (v) {
                    if (v == true) {
                      selected.addAll(downloadable.map((t) => t.id));
                    } else {
                      selected.clear();
                    }
                    onSelectionChanged();
                  },
                ),
                const SizedBox(width: 6),
                Text('Select all', style: TextStyle(color: cs.onSurfaceVariant, fontSize: 13)),
              ]),
            ),
          ),
          SliverList(delegate: SliverChildListDelegate(rows)),
          if (album.copyright.isNotEmpty)
            SliverToBoxAdapter(child: Padding(padding: const EdgeInsets.fromLTRB(12, 22, 12, 6), child: Text(album.copyright, style: TextStyle(color: cs.onSurfaceVariant.withValues(alpha: 0.8), fontSize: 12)))),
          const SliverToBoxAdapter(child: SizedBox(height: 40)),
        ],
      ]),
    );
  }
}
