// /admin/submissions.csv: the submissions list (with its filters) as a
// spreadsheet. (The middleware keeps non-admins out of /admin.)
import type { APIRoute } from 'astro';
import { csvCell, findSubmissions, parseFilters } from '../../lib/adminData';
import { timelapseUrl } from '../../lib/lapse';

export const prerender = false;

export const GET: APIRoute = async ({ url }) => {
  const rows = await findSubmissions(parseFilters(url), { all: true });
  const header = [
    'id', 'day', 'name', 'email', 'slack_id', 'github', 'time_zone', 'status', 'code_url', 'demo_url', 'source_urls',
    'screenshot_url', 'hackatime_minutes', 'hackatime_projects', 'lapse_timelapses', 'description', 'twist', 'audio_url', 'project_kinds', 'printables_url', 'itch_url', 'bot_channel_url', 'guide_track', 'guide_feedback', 'review_note',
    'ari_id', 'ari_error', 'submitted_at',
  ];
  const lines = [
    header.join(','),
    ...rows.map(({ s, u }) =>
      [
        s.id, String(s.day), u.name ?? '', u.email ?? '', u.slackId ?? '', u.githubUsername ?? '', u.timezone, s.status,
        s.codeUrl, s.demoUrl ?? '', s.sourceUrls.join(' '), s.screenshotUrl, String(Math.round(s.hackatimeSeconds / 60)),
        s.hackatimeProjects.join('; '), s.lapseTimelapses.map(timelapseUrl).join(' '), s.description, s.twist ?? '', s.audioUrl ?? '', (s.projectKinds ?? []).join(' '), s.printablesUrl ?? '', s.itchUrl ?? '', s.botChannelUrl ?? '', s.guideTrack ?? '', s.guideFeedback ?? '', s.reviewNote ?? '', s.ariId ?? '',
        s.ariError ?? '', s.submittedAt.toISOString(),
      ].map(csvCell).join(','),
    ),
  ];
  return new Response(lines.join('\n') + '\n', {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="advent-submissions.csv"',
      'Cache-Control': 'private, no-store',
    },
  });
};
