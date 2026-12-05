import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../app/providers.dart';
import '../core/download/download_manager.dart';
import '../core/download/library_store.dart';
import '../core/platform.dart';
import '../widgets/common.dart';

class DownloadsPage extends ConsumerStatefulWidget {
  const DownloadsPage({super.key});

  @override
  ConsumerState<DownloadsPage> createState() => _DownloadsPageState();
}

class _DownloadsPageState extends ConsumerState<DownloadsPage> {
  int _tab = 0;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final manager = ref.watch(downloadManagerProvider);
    final library = ref.watch(libraryStoreProvider);
    final settings = ref.watch(settingsProvider);

    return PageBody(
      maxWidth: 1000,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(32, 8, 32, 0),
        child: Column(children: [
          Row(children: [
            const Text('Downloads', style: TextStyle(fontSize: 26, fontWeight: FontWeight.w800)),
            const Spacer(),
            OutlinedButton.icon(onPressed: () => openFolder(settings.effectiveDownloadDir), icon: const Icon(Icons.folder_open_rounded, size: 18), label: const Text('Open folder')),
            const SizedBox(width: 10),
            if (_tab == 0)
              ListenableBuilder(
                listenable: manager,
                builder: (_, _) => OutlinedButton.icon(
                  onPressed: manager.tasks.any((t) => t.finished) ? manager.removeFinished : null,
                  icon: const Icon(Icons.done_all_rounded, size: 18),
                  label: const Text('Clear finished'),
                ),
              )
            else
              OutlinedButton.icon(
                onPressed: () async {
                  final ok = await showDialog<bool>(
                    context: context,
                    builder: (context) => AlertDialog(
                      title: const Text('Clear history?'),
                      content: const Text('This only forgets the list. Your downloaded files stay on disk.'),
                      actions: [
                        TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Cancel')),
                        FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('Clear')),
                      ],
                    ),
                  );
                  if (ok == true) library.clear();
                },
                icon: const Icon(Icons.delete_sweep_rounded, size: 18),
                label: const Text('Clear history'),
              ),
          ]),
          const SizedBox(height: 14),
          Row(children: [
            SegmentedButton<int>(
              showSelectedIcon: false,
              style: SegmentedButton.styleFrom(backgroundColor: cs.surface.withValues(alpha: 0.85), selectedBackgroundColor: cs.primary, selectedForegroundColor: cs.onPrimary, side: BorderSide(color: cs.outline)),
              segments: const [ButtonSegment(value: 0, label: Text('Queue')), ButtonSegment(value: 1, label: Text('History'))],
              selected: {_tab},
              onSelectionChanged: (s) => setState(() => _tab = s.first),
            ),
          ]),
          const SizedBox(height: 14),
          Expanded(child: _tab == 0 ? _QueueList(manager: manager) : _HistoryList(library: library)),
        ]),
      ),
    );
  }
}

class _QueueList extends StatelessWidget {
  const _QueueList({required this.manager});
  final DownloadManager manager;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
        listenable: manager,
        builder: (context, _) {
          if (manager.tasks.isEmpty) {
            return const EmptyState(icon: Icons.downloading_rounded, title: 'Nothing in the queue', message: 'Search for music and press the download button. Progress shows up here.');
          }
          return ListView.separated(
            padding: const EdgeInsets.only(bottom: 40),
            itemCount: manager.tasks.length,
            separatorBuilder: (_, _) => const SizedBox(height: 12),
            itemBuilder: (context, i) => _TaskCard(key: ValueKey(manager.tasks[i].id), task: manager.tasks[i], manager: manager),
          );
        },
      );
}

class _TaskCard extends StatefulWidget {
  const _TaskCard({super.key, required this.task, required this.manager});
  final DownloadTask task;
  final DownloadManager manager;

  @override
  State<_TaskCard> createState() => _TaskCardState();
}

class _TaskCardState extends State<_TaskCard> {
  bool _open = false;

  String _statusText(DownloadTask t) {
    final pct = (t.progress * 100).floor();
    if (!t.finished) {
      final running = t.jobs.where((j) => j.status == JobStatus.running).toList();
      final detail = running.isNotEmpty ? running.first.phase : 'Queued';
      return '${t.completed}/${t.count} tracks · $pct% · $detail';
    }
    if (t.failed > 0) {
      final err = t.jobs.firstWhere((j) => j.error != null, orElse: () => t.jobs.first).error ?? 'Failed';
      return '${t.failed} failed — $err';
    }
    if (t.status == JobStatus.cancelled) return 'Cancelled';
    final skipped = t.jobs.where((j) => j.status == JobStatus.skipped).length;
    return 'Completed · ${t.completed} tracks${skipped > 0 ? ' ($skipped already on disk)' : ''}';
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final t = widget.task;
    final failed = t.finished && t.failed > 0;
    final done = t.finished && t.failed == 0 && t.status != JobStatus.cancelled;
    final statusColor = failed ? cs.error : (done ? cs.primary : cs.onSurfaceVariant);
    final firstPath = t.jobs.map((j) => j.path).whereType<String>().cast<String?>().firstWhere((p) => p != null, orElse: () => null);

    return Glass(
      padding: const EdgeInsets.all(14),
      child: Column(children: [
        Row(children: [
          SizedBox(width: 58, height: 58, child: CoverImage(url: t.coverUrl, radius: 8, cacheWidth: 160)),
          const SizedBox(width: 14),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(t.title, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
              Text(t.subtitle, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(color: cs.onSurfaceVariant, fontSize: 13)),
              const SizedBox(height: 8),
              ClipRRect(
                borderRadius: BorderRadius.circular(4),
                child: LinearProgressIndicator(value: t.finished ? (failed ? t.progress : 1) : (t.progress == 0 && t.running ? null : t.progress), minHeight: 6, color: failed ? cs.error : cs.primary),
              ),
              const SizedBox(height: 6),
              Text(_statusText(t), maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: statusColor)),
            ]),
          ),
          const SizedBox(width: 10),
          if (!t.finished) IconButton(tooltip: 'Cancel', icon: const Icon(Icons.close_rounded), onPressed: () => widget.manager.cancelTask(t)),
          if (t.finished && (failed || t.status == JobStatus.cancelled)) IconButton(tooltip: 'Retry failed tracks', icon: const Icon(Icons.refresh_rounded), onPressed: () => widget.manager.retryFailed(t)),
          if (t.finished && firstPath != null) IconButton(tooltip: 'Show in folder', icon: const Icon(Icons.folder_open_rounded), onPressed: () => revealInFolder(firstPath)),
          if (t.finished) IconButton(tooltip: 'Remove from list', icon: const Icon(Icons.delete_outline_rounded), onPressed: () => widget.manager.removeTask(t)),
          IconButton(tooltip: _open ? 'Hide tracks' : 'Show tracks', icon: Icon(_open ? Icons.expand_less_rounded : Icons.expand_more_rounded), onPressed: () => setState(() => _open = !_open)),
        ]),
        if (_open) ...[
          const Divider(height: 22),
          for (final j in t.jobs) _JobRow(job: j, manager: widget.manager),
        ],
      ]),
    );
  }
}

class _JobRow extends StatelessWidget {
  const _JobRow({required this.job, required this.manager});
  final TrackJob job;
  final DownloadManager manager;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final (IconData icon, Color color) = switch (job.status) {
      JobStatus.done => (Icons.check_circle_rounded, cs.primary),
      JobStatus.skipped => (Icons.check_circle_outline_rounded, cs.onSurfaceVariant),
      JobStatus.failed => (Icons.error_rounded, cs.error),
      JobStatus.cancelled => (Icons.cancel_outlined, cs.onSurfaceVariant),
      JobStatus.running => (Icons.downloading_rounded, cs.primary),
      JobStatus.queued => (Icons.schedule_rounded, cs.onSurfaceVariant),
    };
    final running = job.status == JobStatus.running;
    final detail = job.status == JobStatus.failed ? (job.error ?? 'Failed') : (running && job.total > 0 ? '${job.phase} · ${formatBytes(job.received)} / ${formatBytes(job.total)}' : job.phase);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(children: [
        Icon(icon, size: 18, color: color),
        const SizedBox(width: 10),
        SizedBox(width: 28, child: Text('${job.track.trackNumber}', style: TextStyle(color: cs.onSurfaceVariant, fontSize: 12.5))),
        Expanded(child: Text(job.track.displayTitle, maxLines: 1, overflow: TextOverflow.ellipsis)),
        const SizedBox(width: 12),
        Flexible(flex: 2, child: Text(detail, maxLines: 1, overflow: TextOverflow.ellipsis, textAlign: TextAlign.right, style: TextStyle(fontSize: 12, color: job.status == JobStatus.failed ? cs.error : cs.onSurfaceVariant))),
        if (running)
          IconButton(tooltip: 'Cancel track', visualDensity: VisualDensity.compact, icon: const Icon(Icons.close_rounded, size: 18), onPressed: () => manager.cancelJob(job)),
      ]),
    );
  }
}

class _HistoryList extends StatelessWidget {
  const _HistoryList({required this.library});
  final LibraryStore library;

  String _ago(DateTime d) {
    final diff = DateTime.now().difference(d);
    if (diff.inMinutes < 1) return 'just now';
    if (diff.inMinutes < 60) return '${diff.inMinutes} min ago';
    if (diff.inHours < 24) return '${diff.inHours} h ago';
    if (diff.inDays < 30) return '${diff.inDays} d ago';
    return '${d.year}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return ListenableBuilder(
      listenable: library,
      builder: (context, _) {
        final entries = library.entries.where((e) => _exists(e.path)).toList();
        if (entries.isEmpty) {
          return const EmptyState(icon: Icons.history_rounded, title: 'No downloads yet', message: 'Tracks you download will be listed here, as long as the files are still on disk.');
        }
        return ListView.builder(
          padding: const EdgeInsets.only(bottom: 40),
          itemCount: entries.length,
          itemBuilder: (context, i) {
            final e = entries[i];
            return Hover(
              builder: (_, hover) => Container(
                margin: const EdgeInsets.only(bottom: 4),
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                decoration: BoxDecoration(color: hover ? cs.surface.withValues(alpha: 0.9) : cs.surface.withValues(alpha: 0.5), borderRadius: BorderRadius.circular(10), border: Border.all(color: hover ? cs.outline : Colors.transparent)),
                child: Row(children: [
                  Tag(e.format, color: e.format == 'FLAC' ? cs.primary : cs.onSurfaceVariant),
                  const SizedBox(width: 14),
                  Expanded(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text(e.title, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600)),
                      Text('${e.artist} · ${e.album}', maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant)),
                    ]),
                  ),
                  Text('${formatBytes(e.size)} · ${_ago(e.at)}', style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant)),
                  IconButton(tooltip: 'Show in folder', icon: const Icon(Icons.folder_open_rounded, size: 20), onPressed: () => revealInFolder(e.path)),
                  IconButton(tooltip: 'Remove from history', icon: const Icon(Icons.close_rounded, size: 18), onPressed: () => library.remove(e.trackKey)),
                ]),
              ),
            );
          },
        );
      },
    );
  }
}

bool _exists(String path) {
  try {
    return FileSystemEntity.typeSync(path) != FileSystemEntityType.notFound;
  } catch (_) {
    return false;
  }
}
