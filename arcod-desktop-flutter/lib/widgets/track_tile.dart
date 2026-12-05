import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../app/providers.dart';
import '../core/api/models.dart';
import '../core/download/download_manager.dart';
import '../core/platform.dart';
import 'common.dart';

/// One track row, shared by search results, album and playlist pages.
class TrackTile extends ConsumerWidget {
  const TrackTile({
    super.key,
    required this.track,
    required this.onDownload,
    this.showCover = false,
    this.showNumber = false,
    this.showAlbum = false,
    this.checked,
    this.onChecked,
    this.highlight = false,
    this.onTap,
  });

  final Track track;
  final VoidCallback onDownload;
  final bool showCover;
  final bool showNumber;
  final bool showAlbum;
  final bool? checked;
  final ValueChanged<bool>? onChecked;
  final bool highlight;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cs = Theme.of(context).colorScheme;
    final library = ref.watch(libraryStoreProvider);
    final manager = ref.watch(downloadManagerProvider);
    final key = '${track.source.name}:${track.id}';

    return ListenableBuilder(
      listenable: Listenable.merge([library, manager]),
      builder: (context, _) {
        final have = library.has(key);
        final active = manager.activeStatus(key);
        Widget trailing;
        if (active != null) {
          trailing = Tooltip(
            message: active == JobStatus.running ? 'Downloading…' : 'Queued',
            child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2, value: active == JobStatus.queued ? 0 : null)),
          );
        } else if (have) {
          trailing = Tooltip(message: 'Downloaded — click to download again', child: IconButton(icon: Icon(Icons.check_circle_rounded, color: cs.primary, size: 22), onPressed: onDownload));
        } else {
          trailing = Tooltip(message: 'Download', child: IconButton(icon: const Icon(Icons.download_rounded, size: 22), onPressed: track.streamable || track.source == MusicSource.tidal ? onDownload : null));
        }

        return Hover(
          builder: (context, hover) => GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: onTap,
            child: AnimatedContainer(
              duration: const Duration(milliseconds: 120),
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
              decoration: BoxDecoration(
                color: highlight ? cs.primary.withValues(alpha: 0.14) : (hover ? cs.surfaceContainerHighest.withValues(alpha: 0.5) : Colors.transparent),
                borderRadius: BorderRadius.circular(10),
              ),
              child: Row(children: [
                if (checked != null) ...[
                  Checkbox(value: checked, onChanged: (v) => onChecked?.call(v ?? false)),
                  const SizedBox(width: 6),
                ],
                if (showNumber) SizedBox(width: 30, child: Text('${track.trackNumber}', textAlign: TextAlign.center, style: TextStyle(color: cs.onSurfaceVariant, fontFeatures: const [FontFeature.tabularFigures()]))),
                if (showCover) ...[
                  SizedBox(width: 46, height: 46, child: CoverImage(url: track.album?.coverSmall, radius: 7, cacheWidth: 120)),
                  const SizedBox(width: 12),
                ],
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Row(children: [
                      Flexible(child: Text(track.displayTitle, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600))),
                      if (track.explicit) ...[const SizedBox(width: 8), Tag('E', color: cs.onSurfaceVariant)],
                      if (!track.streamable && track.source == MusicSource.qobuz) ...[const SizedBox(width: 8), Tag('Unavailable', color: cs.error)],
                    ]),
                    const SizedBox(height: 2),
                    Text(
                      [track.artistName, if (showAlbum && (track.album?.title ?? '').isNotEmpty) track.album!.displayTitle].where((e) => e.isNotEmpty).join(' · '),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant),
                    ),
                  ]),
                ),
                if (track.hires) ...[Tag('${track.maxBitDepth}-bit', color: cs.primary), const SizedBox(width: 12)],
                SizedBox(width: 48, child: Text(formatDuration(track.duration), textAlign: TextAlign.right, style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant, fontFeatures: const [FontFeature.tabularFigures()]))),
                const SizedBox(width: 4),
                SizedBox(width: 44, child: Center(child: trailing)),
              ]),
            ),
          ),
        );
      },
    );
  }
}
