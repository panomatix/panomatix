# Guide du modérateur : la page « À valider »

La page **À valider** rassemble tout ce qui attend une décision humaine :

- les **rassemblements** : des panneaux qui sont très probablement le même panneau ;
- les **images** : des images de `road_sign_images/` qu'aucun panneau national n'utilise encore.

Rien ne change dans la base tant qu'une proposition n'est pas acceptée. Une proposition acceptée est appliquée
aussitôt et apparaît dans l'historique des panneaux concernés.

## Accéder à la page

Connectez-vous avec un compte modérateur, puis cliquez sur **À valider** dans la barre bleue en haut, à côté
de « Utilisateurs ».

## Greffer des panneaux OTHER depuis un panneau

Sur la page d'un panneau, cliquez sur **Analyser les panneaux OTHER**. Le site cherche tous les panneaux hors
Convention qui pourraient en faire partie (même sens, aucun pays en commun) et les range en *Même panneau*,
*Probablement le même panneau* et *À vérifier*. Pour chaque panneau national, il propose un dessin :
celui qui a la même apparence, un dessin proche, ou **un nouveau dessin**. Changez ce que vous voulez, cochez,
puis **Greffer les panneaux cochés**. Un panneau resté sans pays est supprimé (restaurable depuis son historique).

## Réorganiser et nettoyer les dessins

- **Réorganiser** (page d'un panneau) : le site lit l'image de chaque panneau national (forme, couleur de fond)
  et liste ceux qui sont rangés dans un dessin d'une autre apparence, par exemple un panneau à fond vert dans un
  dessin à fond blanc. Chacun va dans le dessin de son apparence, ou dans un nouveau dessin (un par apparence).
  **Analyser toute la catégorie** fait la même chose pour tous les panneaux de la catégorie. La lecture est
  approximative (environ 85 % juste sur le fond) : regardez les vignettes, décochez, puis **Déplacer les cochés**.
  Plus bas, les panneaux nationaux dont la description correspond mieux à un autre panneau (comparaison par les mots).
- **Dessins vides (n)** : apparaît quand le panneau a des dessins qu'aucun pays n'utilise et que la Convention ne
  dessine pas. Cochez, puis **Supprimer les dessins cochés** (restaurable depuis l'historique).

## Remplir la file

| Source | Comment |
|---|---|
| Contributeurs | Les rassemblements proposés depuis une page de panneau arrivent seuls, en tête de file. |
| **Chercher des doublons** | Le site compare les panneaux une fois, quand vous cliquez. Les groupes trouvés vont dans *Rassemblements*. |
| **Ajouter un lot**, images | Sur l'ordinateur : `python3 tools/mapping/propose.py --batch 100`, puis déposez `tools/mapping/work/proposals.json`. |
| **Ajouter un lot**, rassemblements | Sur l'ordinateur : `python3 tools/gather/gather.py …` (voir `tools/gather/README.md`), puis déposez `tools/gather/work/plan.json`. |

Vous pouvez déposer le même fichier plusieurs fois : ce qui est déjà en attente ou déjà décidé n'est pas
ajouté une deuxième fois. Une image refusée ne revient jamais. Un groupe refusé non plus.

## Traiter une proposition

La page en montre une à la fois. Les onglets **Tout**, **Rassemblements** et **Images** indiquent combien il en
reste. Chaque proposition affiche sa confiance (barre et %), sa justification et, si elle est très sûre, le
badge « sûre ».

### Un rassemblement

- Le panneau encadré en vert est celui qui **reste** ; les autres le **rejoignent** puis sont supprimés
  (restaurables depuis leur historique).
- Cliquez sur une référence pour ouvrir le panneau dans un nouvel onglet en cas de doute.
- **Accepter** (A) : les panneaux sont rassemblés tout de suite.
- **Décochez** un panneau avant d'accepter pour le laisser de côté.
- **Refuser** (X) : rien ne change, et ce groupe ne sera plus proposé.

### Une image

À gauche l'image à classer (avec ce que Florence-2 y a lu), à droite le panneau proposé avec son image.

- **Accepter** (A) : l'image est rattachée au code, ou le nouveau code est ajouté à côté du panneau proposé.
- **1** à **6** : prendre une des autres possibilités affichées en dessous.
- **Corriger** (C) : tapez le bon code. L'aperçu du panneau s'affiche, puis cliquez sur
  **Accepter avec cette correction**.
  - Pour un code qui n'existe pas encore : choisissez « un nouveau code, à côté d'un autre », tapez le nouveau
    code (`gr:K-12a`) et le code d'un panneau qui lui correspond (`fr:A14`). Le nouveau code rejoint ce panneau,
    dans le même design ; si le pays y a déjà un panneau national, il en devient une variante.
  - « l'afficher partout pour ce code » fait de cette image celle montrée partout pour le code.
- **Refuser** (X) : l'image ne sera plus proposée.

Une image est rattachée à **un seul** code ; un code peut avoir **plusieurs** images. Une image ajoutée ne
remplace pas l'image affichée du code, sauf si vous cochez « l'afficher partout ».

**Passer** (→) laisse une proposition en attente pour plus tard ; **←** revient à la précédente.

## Touches

| Touche | Action |
|---|---|
| **A** ou **Entrée** | accepter |
| **X** | refuser |
| **C** | corriger (images) |
| **1** à **6** | autre possibilité (images) |
| **←** **→** | précédente / suivante |

## Aller vite

1. Choisissez l'onglet *Images* ou *Rassemblements* : les propositions sont triées des plus sûres aux moins sûres.
2. Regardez les premières. Si les « sûres » sont justes, cliquez sur **Accepter les sûres (n)** : elles sont
   acceptées d'un coup, après confirmation.
3. Traitez le reste au clavier : **A** ou **X**, la suivante s'affiche toute seule.

## Si ça se passe mal

- **Un message d'erreur en acceptant** (par exemple « no sign has the code … ») : le panneau a changé depuis la
  proposition. Corrigez-la ou refusez-la ; elle reste en attente tant que vous n'avez rien décidé.
- **Une erreur après coup** : ouvrez l'historique du panneau concerné et annulez la modification. Pour une
  image, vous pouvez aussi la masquer avec ✕ dans l'éditeur du panneau national, ou choisir une autre image
  affichée avec ★.

## Le cycle complet

1. Sur l'ordinateur, un lot : `python3 tools/mapping/propose.py --batch 100`.
2. Sur le site, **À valider** → **Ajouter un lot** → `tools/mapping/work/proposals.json`.
3. Valider.
4. Lot suivant.

Le calcul des propositions ne tourne jamais sur le site : seule la recherche de doublons y est faite, et
seulement quand vous cliquez.

## Sans la page (ligne de commande)

- `npm run push-mapping -- --dry-run`, puis `npm run push-mapping` : importe les images validées dans la page
  locale `tools/mapping/review.py` (voir `tools/mapping/README.md`).
- `npm run apply-gathering -- <plan.json> [--dry-run]` : rassemble **sans validation** les groupes sûrs d'un plan
  (les autres vont dans la page). À éviter si vous voulez tout valider à la main.
