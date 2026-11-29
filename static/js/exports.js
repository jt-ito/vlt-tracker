  // ── Export in MyAnimeList format ─────────────────────────────────────────────
  // MyAnimeList's importer, and AniList's ("Import your lists"), read this XML. Both match
  // series by MyAnimeList id, so only entries with a stored MAL id can be exported. The id is
  // learned from AniList pulls (AniList knows it as idMal) and from MAL list imports.

  const MAL_EXPORT_STATUS = { reading: 'Reading', rereading: 'Reading', planning: 'Plan to Read', completed: 'Completed', paused: 'On-Hold', dropped: 'Dropped' };

  const cdata = s => '<![CDATA[' + String(s ?? '').split(']]>').join(']]]]><![CDATA[>') + ']]>';

  function buildMalXml(list) {
    const rows = list.map(e => `  <manga>
    <manga_mangadb_id>${e.malId}</manga_mangadb_id>
    <manga_title>${cdata(e.title)}</manga_title>
    <manga_volumes>${e.volumesTotal || 0}</manga_volumes>
    <manga_chapters>${e.chaptersTotal || 0}</manga_chapters>
    <my_id>0</my_id>
    <my_read_volumes>${e.volumesRead || 0}</my_read_volumes>
    <my_read_chapters>${e.chaptersRead || 0}</my_read_chapters>
    <my_start_date>0000-00-00</my_start_date>
    <my_finish_date>0000-00-00</my_finish_date>
    <my_scanalation_group>${cdata('')}</my_scanalation_group>
    <my_score>0</my_score>
    <my_storage>${cdata('')}</my_storage>
    <my_retail_volumes>0</my_retail_volumes>
    <my_status>${MAL_EXPORT_STATUS[e.status] || 'Plan to Read'}</my_status>
    <my_comments>${cdata(e.notes)}</my_comments>
    <my_times_read>${e.status === 'rereading' ? 1 : 0}</my_times_read>
    <my_tags>${cdata('')}</my_tags>
    <my_reread_value>${cdata('')}</my_reread_value>
    <update_on_import>1</update_on_import>
  </manga>`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8" ?>
<myanimelist>
  <myinfo>
    <user_export_type>2</user_export_type>
    <user_total_manga>${list.length}</user_total_manga>
  </myinfo>
${rows}
</myanimelist>
`;
  }

  function downloadText(name, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function exportMalXml() {
    const withId = entries.filter(e => e.malId);
    if (!withId.length) {
      showNotice('None of your entries has a MyAnimeList id yet. Pull info from AniList on an entry (it learns the id), or import a MAL list, then try again.', { ms: 15000 });
      return;
    }
    downloadText(`vlt-tracker-mal-${new Date().toISOString().slice(0, 10)}.xml`, buildMalXml(withId), 'application/xml');
    const skipped = entries.length - withId.length;
    showNotice(`Exported ${withId.length} entr${withId.length === 1 ? 'y' : 'ies'} in MyAnimeList format.${skipped ? ` ${skipped} without a MyAnimeList id ${skipped === 1 ? 'was' : 'were'} left out.` : ''}`, { ms: 12000 });
  }
