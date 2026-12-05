import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../app/actions.dart';
import '../app/providers.dart';
import '../app/routes.dart';
import '../core/api/api_client.dart';
import '../core/platform.dart';
import '../widgets/common.dart';
import '../widgets/track_tile.dart';

class PlaylistPage extends ConsumerWidget {
  const PlaylistPage({super.key, required this.args});
  final PlaylistArgs args;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cs = Theme.of(context).colorScheme;
    final async = ref.watch(playlistProvider(args.id));
    return PageBody(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(32, 0, 32, 0),
        child: Column(children: [
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton.icon(onPressed: () => Navigator.of(context).maybePop(), icon: const Icon(Icons.arrow_back_rounded, size: 18), label: const Text('Back')),
          ),
          Expanded(
            child: async.when(
              loading: () => const Center(child: CircularProgressIndicator()),
              error: (e, _) => ErrorState(message: e is ApiException ? e.message : 'Could not load this playlist.', onRetry: () => ref.invalidate(playlistProvider(args.id))),
              data: (pl) {
                final ui = UiActions(context, ref);
                final total = pl.tracks.fold<int>(0, (a, t) => a + t.duration);
                return Scrollbar(
                  child: CustomScrollView(slivers: [
                    SliverToBoxAdapter(
                      child: Padding(
                        padding: const EdgeInsets.only(bottom: 22),
                        child: Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
                          SizedBox(width: 200, height: 200, child: CoverImage(url: pl.coverUrl.isNotEmpty ? pl.coverUrl : (pl.tracks.isNotEmpty ? pl.tracks.first.album?.coverLarge : null), radius: 14, cacheWidth: 600, icon: Icons.queue_music_rounded)),
                          const SizedBox(width: 26),
                          Expanded(
                            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                              Tag('Playlist', color: cs.primary, filled: true),
                              const SizedBox(height: 10),
                              Text(pl.name, maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 30, fontWeight: FontWeight.w800)),
                              const SizedBox(height: 6),
                              Text([if (pl.owner.isNotEmpty) 'by ${pl.owner}', '${pl.tracks.length} tracks', if (total > 0) formatTotalDuration(total)].join('  ·  '), style: TextStyle(color: cs.onSurfaceVariant)),
                              const SizedBox(height: 18),
                              FilledButton.icon(
                                onPressed: pl.tracks.isEmpty
                                    ? null
                                    : () {
                                        ref.read(downloadManagerProvider).enqueuePlaylist(pl.name, pl.tracks);
                                        toast(context, 'Queued playlist “${pl.name}” (${pl.tracks.length} tracks)');
                                      },
                                icon: const Icon(Icons.download_rounded, size: 20),
                                label: const Text('Download playlist'),
                              ),
                            ]),
                          ),
                        ]),
                      ),
                    ),
                    SliverList.builder(
                      itemCount: pl.tracks.length,
                      itemBuilder: (context, i) {
                        final t = pl.tracks[i];
                        return TrackTile(
                          track: t,
                          showCover: true,
                          showAlbum: true,
                          onDownload: () => ui.downloadTrack(t),
                          onTap: t.album != null && t.album!.id.isNotEmpty ? () => ui.openAlbum(t.album!, highlight: t.id) : null,
                        );
                      },
                    ),
                    const SliverToBoxAdapter(child: SizedBox(height: 40)),
                  ]),
                );
              },
            ),
          ),
        ]),
      ),
    );
  }
}
