import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../app/actions.dart';
import '../app/providers.dart';
import '../core/api/models.dart';
import 'common.dart';

class _RoundAction extends StatelessWidget {
  const _RoundAction({required this.icon, required this.tooltip, required this.onTap, this.busy = false});
  final IconData icon;
  final String tooltip;
  final VoidCallback? onTap;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Tooltip(
      message: tooltip,
      child: Material(
        color: cs.surface.withValues(alpha: 0.9),
        shape: CircleBorder(side: BorderSide(color: cs.outline)),
        child: InkWell(
          customBorder: const CircleBorder(),
          onTap: busy ? null : onTap,
          child: SizedBox(
            width: 38,
            height: 38,
            child: Center(
              child: busy ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)) : Icon(icon, size: 19, color: cs.onSurface),
            ),
          ),
        ),
      ),
    );
  }
}

class AlbumCard extends ConsumerStatefulWidget {
  const AlbumCard({super.key, required this.album});
  final Album album;

  @override
  ConsumerState<AlbumCard> createState() => _AlbumCardState();
}

class _AlbumCardState extends ConsumerState<AlbumCard> {
  bool _busy = false;

  Future<void> _download() async {
    setState(() => _busy = true);
    try {
      await UiActions(context, ref).downloadAlbum(widget.album);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final a = widget.album;
    final library = ref.watch(libraryStoreProvider);
    final downloaded = ListenableBuilder(
      listenable: library,
      builder: (_, _) => library.albumIds.contains(a.id) ? Tag('Downloaded', color: cs.primary, overlay: true, icon: Icons.check_rounded) : const SizedBox.shrink(),
    );
    return Hover(
      builder: (context, hover) => GestureDetector(
        onTap: () => UiActions(context, ref).openAlbum(a),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 160),
          curve: Curves.easeOut,
          padding: const EdgeInsets.all(8),
          transform: Matrix4.translationValues(0, hover ? -3 : 0, 0),
          decoration: BoxDecoration(
            color: cs.surface,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: hover ? cs.primary.withValues(alpha: 0.6) : cs.outline),
            boxShadow: [BoxShadow(color: Colors.black.withValues(alpha: hover ? 0.38 : 0.16), blurRadius: hover ? 26 : 8, offset: Offset(0, hover ? 10 : 3))],
          ),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            AspectRatio(
              aspectRatio: 1,
              child: Stack(fit: StackFit.expand, children: [
                CoverImage(url: a.coverLarge.isNotEmpty ? a.coverLarge : a.coverSmall, radius: 9),
                AnimatedOpacity(
                  opacity: hover || _busy ? 1 : 0,
                  duration: const Duration(milliseconds: 160),
                  child: Container(
                    decoration: BoxDecoration(color: Colors.black.withValues(alpha: 0.58), borderRadius: BorderRadius.circular(9)),
                    child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                      _RoundAction(icon: Icons.download_rounded, tooltip: 'Download album', onTap: _download, busy: _busy),
                      const SizedBox(width: 8),
                      _RoundAction(icon: Icons.person_rounded, tooltip: 'Artist', onTap: a.artistId.isEmpty ? null : () => UiActions(context, ref).openArtist(a.artistId, a.source, name: a.artistName)),
                      const SizedBox(width: 8),
                      _RoundAction(icon: Icons.info_outline_rounded, tooltip: 'Details', onTap: () => UiActions(context, ref).openAlbum(a)),
                    ]),
                  ),
                ),
                Positioned(left: 6, top: 6, child: Wrap(spacing: 4, children: [if (a.hires) Tag('Hi-Res', color: cs.primary, overlay: true)])),
                Positioned(right: 6, top: 6, child: downloaded),
                if (a.explicit) Positioned(left: 6, bottom: 6, child: Tag('E', color: cs.onSurface, overlay: true)),
              ]),
            ),
            const SizedBox(height: 10),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 4),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(a.displayTitle, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600)),
                const SizedBox(height: 2),
                Text(a.artistName, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant)),
                const SizedBox(height: 2),
                Text([if (a.year.isNotEmpty) a.year, if (a.tracksCount > 0) '${a.tracksCount} tracks'].join(' · '),
                    maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant.withValues(alpha: 0.8))),
              ]),
            ),
          ]),
        ),
      ),
    );
  }
}

class ArtistCard extends ConsumerWidget {
  const ArtistCard({super.key, required this.artist});
  final Artist artist;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cs = Theme.of(context).colorScheme;
    return Hover(
      builder: (context, hover) => GestureDetector(
        onTap: () => UiActions(context, ref).openArtist(artist.id, artist.source, name: artist.name, imageUrl: artist.imageUrl),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 160),
          padding: const EdgeInsets.all(14),
          transform: Matrix4.translationValues(0, hover ? -3 : 0, 0),
          decoration: BoxDecoration(
            color: cs.surface,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: hover ? cs.primary.withValues(alpha: 0.6) : cs.outline),
            boxShadow: [BoxShadow(color: Colors.black.withValues(alpha: hover ? 0.35 : 0.14), blurRadius: hover ? 24 : 8, offset: Offset(0, hover ? 9 : 3))],
          ),
          child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
            AspectRatio(aspectRatio: 1, child: ClipOval(child: CoverImage(url: artist.imageUrl, radius: 0, icon: Icons.person_rounded))),
            const SizedBox(height: 12),
            Text(artist.name, maxLines: 1, overflow: TextOverflow.ellipsis, textAlign: TextAlign.center, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600)),
            if (artist.albumsCount > 0) Text('${artist.albumsCount} releases', style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant)),
          ]),
        ),
      ),
    );
  }
}
