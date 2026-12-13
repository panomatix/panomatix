# Reclassification of the OTHER signs

The 17,763 national signs with no Vienna equivalent (`OTHER:…`) were grouped automatically and are messy: the
same sign of several countries sits on several OTHER pages, some are in the wrong category, and some are in
fact Convention signs (often additional panels, category H). Their national descriptions are also empty.

This tool proposes the fixes; the server applies them as ordinary, versioned edits.

| Step | Where | What |
|---|---|---|
| `texts.py` | CPU, network | Official name of each national sign in its language(s) and English: captions of the national catalogues on Wikipedia / the OSM wiki (`road_sign_images/images_links.json`, `data_to_help/`), then the multilingual descriptions on Wikimedia Commons. Nothing invented or machine-translated. |
| `embed.py` | **GPU** | Visual fingerprint of every picture (DINOv2) and of the official Convention drawings. |
| `propose.py` | CPU/GPU | `merge` (same sign on two OTHER pages → into the **lowest number**, the reference for classification), `attach` (OTHER that is a Convention sign → into it), `describe` (empty description fields). |
| `review.py` | CPU | `review.html`: every proposal with the pictures side by side, a checkbox each. |
| `npm run apply-changeset` | server | Applies the automatic proposals, or those ticked in the review page. |

**Automatic only when certain**: near-identical fingerprints **and** Florence-2 (`signs_by_country/`) agrees on
shape, colours and the text read on the sign **and** the two pictures overlap pixel for pixel (not mirrored)
**and** they come from different countries (one country never uses two codes for one sign). Text Florence-2
cannot read (another script) is never taken as equal. Everything else goes to review; signs whose readable texts
clearly differ ("100 m" / "200 m") are not even proposed.

**Safe to apply**: the proposals are made against the live database (`/api/v1/export`) and carry each sign's
version; a sign edited on the site since is left alone. A national sign landing where its country already has
one is merged into it (codes, OSM tags, sources). An OTHER sign left with no country is deleted (restorable),
its reference kept in the target's `legacyReferences`. Descriptions only fill empty fields.

## On RunPod

A pod with the PyTorch image and any RTX card (8 GB is plenty):

```sh
apt-get update && apt-get install -y libcairo2          # SVG rendering
git clone --depth 1 https://github.com/tes-maker/panomatix.git && cd panomatix
pip install -r tools/reclassify/requirements.txt
sh tools/reclassify/run.sh                               # ≈ 30–60 min, mostly texts (polite to Wikimedia)
```

The repository's `signs_by_country/` (Florence-2 analysis) must be there: commit it, or copy it to the pod
(`scp -r signs_by_country root@<pod>:panomatix/`). Then copy the results back:

```sh
scp root@<pod>:panomatix/tools/reclassify/work/{changeset.json,review.html} .
```

Thresholds: `python propose.py --auto 0.975 --review 0.92 --attach-auto 0.95` (similarities, 0–1).

## Review and apply

For the local swipe review, run `python3 tools/reclassify/swipe_review.py` and open
`http://127.0.0.1:8765`. Decisions and chosen destinations are saved in
`tools/reclassify/work/decisions.json`. For an attachment, the **Panneau** buttons choose another Vienna
reference and the **Design** buttons choose the destination design for all national signs in that proposal.
The images shown for a design are its official drawings and national signs, when available.
If there is no official drawing for the selected design, the review explicitly says so rather than showing
a different variant as though it matched. The comparison areas scroll independently to keep the controls
in place while navigating.
Design navigation follows the number of national signs, from most to fewest (ties keep their original order).
Changing the Vienna reference selects the design with the most national signs first; an existing selection
is retained until changed. When the proposal does not identify a single design, the most populated design
is shown as a preview. If a national sign has no assigned design, choose a design explicitly before approving;
otherwise a preview does not change the proposal's original per-sign designs.

The downloaded `approved.json` contains the selected destinations as well as approved IDs. Before applying
it, update the server's `website/server/changeset.js` and `website/server/cli.js` to the version supporting
`overrides`; older versions silently ignore these choices. Destination versions are checked just like the
original proposal, and a missing or changed destination is skipped. Automatic proposals that have not been
explicitly rejected and all descriptions are included in the download, as in the original review workflow.

1. Open `review.html` in a browser: automatic proposals are ticked, the others not. Tick / untick, then
   **Download approved.json**; alternatively, use the swipe review and its download button.
2. On the server (dry run first, then for real):

```sh
scp changeset.json approved.json root@<server>:/tmp/
ssh root@<server> 'cd /opt/panomatix/website && runuser -u panomatix -- /opt/node-24/bin/node server/cli.js apply-changeset /tmp/changeset.json --approved=/tmp/approved.json --dry-run'
ssh root@<server> 'cd /opt/panomatix/website && runuser -u panomatix -- /opt/node-24/bin/node server/cli.js apply-changeset /tmp/changeset.json --approved=/tmp/approved.json'
```

Without `--approved`, only the automatic proposals are applied. Every change is in the history of the signs
and can be reverted there.
