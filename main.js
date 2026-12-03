'use strict';
// electron-teams : Microsoft Teams web dans sa propre fenêtre, avec l'Electron des dépôts Arch.
// Même principe qu'electron-outlook (bulle de non-lus et fond orange dans la barre des tâches de KDE,
// zone de notification, fermeture = réduction (sauf en fin de session), lancement réduit), plus ce qu'il faut pour les appels :
// micro, caméra, partage d'écran sous Wayland (portail xdg-desktop-portal via PipeWire), sonneries
// fenêtre réduite. Techniques reprises de teams-for-linux (GPL-3.0), code réécrit.
const { app, BrowserWindow, Menu, Tray, clipboard, desktopCapturer, dialog, ipcMain, nativeImage, screen, session, shell } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const NOM = 'electron-teams';
const URL_ACCUEIL = 'https://teams.cloud.microsoft/';
const PARTITION = 'persist:teams';
const DEBUG = process.env.ELECTRON_TEAMS_DEBUG === '1';
const ICONE = path.join(__dirname, 'icones', `${NOM}-64.png`);
const ICONE_ZONE = path.join(__dirname, 'icones', `${NOM}-32.png`);
// Pastille de disponibilité sur l'icône de la zone de notification, pour chaque statut lu dans Teams (preload.js).
const iconeStatut = (nom) => path.join(__dirname, 'icones', `statut-${nom}-32.png`);
const PRESENCES = {
  disponible: { icone: iconeStatut('disponible'), libelle: 'Disponible' },
  'apparaitre-absent': { icone: iconeStatut('apparaitre-absent'), libelle: 'Apparaître absent' },
  'de-retour': { icone: iconeStatut('de-retour'), libelle: 'De retour sous peu' },
  absent: { icone: iconeStatut('absent'), libelle: 'Absent' },
  'hors-bureau': { icone: iconeStatut('hors-bureau'), libelle: 'Hors bureau' },
  occupe: { icone: iconeStatut('occupe'), libelle: 'Occupé' },
  'en-appel': { icone: iconeStatut('en-appel'), libelle: 'En appel' },
  'en-reunion': { icone: iconeStatut('en-reunion'), libelle: 'En réunion' },
  presentation: { icone: iconeStatut('presentation'), libelle: 'Présentation en cours' },
  'ne-pas-deranger': { icone: iconeStatut('ne-pas-deranger'), libelle: 'Ne pas déranger' },
  concentration: { icone: iconeStatut('concentration'), libelle: 'Concentration' },
  'hors-ligne': { icone: iconeStatut('hors-ligne'), libelle: 'Hors ligne' },
  inconnu: { icone: iconeStatut('inconnu'), libelle: 'Statut inconnu' },
};
// Identifiants du menu de statut de Teams, pour un statut choisi à la main (zone de notification, lanceur).
const STATUTS_TEAMS = {
  disponible: 'available',
  occupe: 'busy',
  'ne-pas-deranger': 'do_not_disturb',
  'de-retour': 'be_right_back',
  'apparaitre-absent': 'appear_away',
  'hors-ligne': 'appear_offline',
};
// Données (session Microsoft, cache, fenêtre) dans ~/.config/electron-teams.
app.setPath('userData', path.join(app.getPath('appData'), NOM));
const FICHIER_FENETRE = path.join(app.getPath('userData'), 'fenetre.json');
// Pendant ce délai après le premier écran de Teams, le compteur se met en place sans fond orange.
const DELAI_DEMARRAGE_MS = 20000;
// Délai laissé à Teams, après un clic sur « Se connecter » du bandeau d'authentification, pour ouvrir sa fenêtre
// de connexion ou rediriger la page. Passé ce délai sans l'un ni l'autre, la réinitialisation de la session est proposée.
const DELAI_RECONNEXION_MS = 5000;
// Stockage du site Teams vidé à la réinitialisation ; les cookies de login.microsoftonline.com sont gardés.
const STOCKAGES_TEAMS = ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage'];

// Domaines Microsoft gardés dans l'application (Teams, connexion, réunions, fenêtres détachées).
// Tout autre lien qui ouvre une nouvelle fenêtre part dans le navigateur par défaut.
const DOMAINES_MICROSOFT = [
  'cloud.microsoft', 'teams.microsoft.com', 'teams.live.com', 'skype.com', 'office.com', 'office.net',
  'office365.com', 'live.com', 'microsoftonline.com', 'microsoft.com', 'msauth.net', 'msftauth.net',
];
// Nom de la fenêtre flottante de réunion ouverte par preload.js (même valeur que là-bas).
const FENETRE_FLOTTANTE = 'electron-teams-fenetre-flottante';
// Appels : micro et caméra (media), partage d'écran (display-capture), choix de la sortie audio,
// écran gardé allumé (screen-wake-lock), placement des fenêtres de réunion (window-management).
const PERMISSIONS = new Set([
  'notifications', 'media', 'display-capture', 'speaker-selection', 'screen-wake-lock',
  'window-management', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen',
  'idle-detection', 'keyboardLock',
]);

const log = (...a) => { if (DEBUG) console.log('[electron-teams]', ...a); };

function estMicrosoft(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && DOMAINES_MICROSOFT.some((d) => hostname === d || hostname.endsWith(`.${d}`));
  } catch { return false; }
}

// Liens réécrits par Microsoft Defender (*.safelinks.protection.outlook.com?url=…) : domaine
// Microsoft, mais destination externe.
function estSafeLinks(url) {
  try { return new URL(url).hostname.endsWith('.safelinks.protection.outlook.com'); } catch { return false; }
}
// Adresse réelle d'un lien Safe Links, pour la copie.
function lienReel(url) {
  try { return estSafeLinks(url) ? new URL(url).searchParams.get('url') || url : url; } catch { return url; }
}

function ouvrirDansNavigateur(url) {
  log('navigateur :', url);
  if (/^(https?|mailto):/.test(url)) shell.openExternal(url);
}

// Menu contextuel (Electron n'en a aucun par défaut) : liens, texte sélectionné, champs de saisie.
function menuContextuel(wc, p) {
  const modele = [];
  if (/^(https?|mailto):/.test(p.linkURL)) {
    modele.push(
      { label: 'Ouvrir le lien dans le navigateur', click: () => ouvrirDansNavigateur(p.linkURL) },
      { label: "Copier l'adresse du lien", click: () => clipboard.writeText(lienReel(p.linkURL).replace(/^mailto:/, '')) },
    );
  }
  if (p.isEditable && p.misspelledWord) {
    if (modele.length) modele.push({ type: 'separator' });
    for (const mot of p.dictionarySuggestions.slice(0, 5)) {
      modele.push({ label: mot, click: () => wc.replaceMisspelling(mot) });
    }
    modele.push({ label: 'Ajouter au dictionnaire', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
  }
  if (p.isEditable || p.selectionText.trim()) {
    if (modele.length) modele.push({ type: 'separator' });
    if (p.isEditable) modele.push({ label: 'Couper', role: 'cut', enabled: p.editFlags.canCut });
    modele.push({ label: 'Copier', role: 'copy', enabled: p.editFlags.canCopy });
    if (p.isEditable) modele.push({ label: 'Coller', role: 'paste', enabled: p.editFlags.canPaste });
  }
  if (modele.length) Menu.buildFromTemplate(modele).popup({ window: BrowserWindow.fromWebContents(wc) });
}

// Lien de réunion reçu en argument : msteams:/l/meetup-join/… ou https://teams.microsoft.com/l/…
function lienTeams(argv) {
  for (const a of argv) {
    if (/^msteams:/i.test(a)) return `https://teams.microsoft.com/${a.replace(/^msteams:\/*/i, '')}`;
    if (/^https:\/\//i.test(a) && estMicrosoft(a) && /\/l\//.test(a)) return a;
  }
  return null;
}

// Le WM_CLASS / app_id Wayland doit valoir « electron-teams » pour que KDE relie la fenêtre
// à electron-teams.desktop (icône, regroupement, bulle).
app.setName(NOM);
app.setDesktopName(`${NOM}.desktop`);
// Microsoft n'aime pas les navigateurs inconnus : on se présente comme un Chrome ordinaire.
app.userAgentFallback = app.userAgentFallback.replace(/ (electron-teams|Teams|Electron)\/\S+/g, '');

// Partage d'écran sous Wayland par PipeWire (sélecteur de KDE). Sonneries et sons de notification
// sans clic préalable. Touches multimédia laissées au système (pas de pause de Spotify par Teams).
app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Mode debug : protocole DevTools sur 127.0.0.1:9333, pour inspecter la page depuis un outil externe.
if (DEBUG) app.commandLine.appendSwitch('remote-debugging-port', '9333');

if (!app.requestSingleInstanceLock()) app.exit(0);

let fenetre = null;
let zone = null;
let quitter = false;
let nonLus = -1;
let presence = null;
let finDemarrage = Infinity;
let derniereConnexion = 0;
let reinitialisationProposee = false;

function gdbus(args, rappel) {
  execFile('gdbus', args, (err, sortie) => {
    if (err) console.error('[electron-teams] gdbus :', err.message);
    else if (rappel) rappel(sortie);
  });
}

// --- Déconnexion ou extinction : KWin demande à chaque fenêtre de se fermer, puis attend.
// Ce n'est pas le moment de réduire : la fenêtre resterait et KWin afficherait « Les applications
// suivantes n'ont pas été fermées », avec une déconnexion forcée au bout de 2 minutes.
// ksmserver répond isShuttingDown = true pendant toute la fin de session (false hors KDE ou en cas d'erreur).
function finDeSession(rappel) {
  execFile('gdbus', ['call', '--session', '--dest', 'org.kde.ksmserver', '--object-path', '/KSMServer',
    '--method', 'org.kde.KSMServerInterface.isShuttingDown'], { timeout: 2000 },
  (err, sortie) => rappel(!err && /true/.test(sortie)));
}

// --- Script KWin chargé par D-Bus, exécuté une fois puis déchargé : sous Wayland, une application ne peut
// ni faire clignoter son bouton ni se remettre d'elle-même au premier plan.
function scriptKWin(nom, code) {
  const script = path.join(app.getPath('userData'), `${nom}.js`);
  fs.writeFileSync(script, code);
  const kwin = ['call', '--session', '--dest', 'org.kde.KWin'];
  const nomScript = `${NOM}-${nom}`;
  gdbus([...kwin, '--object-path', '/Scripting', '--method', 'org.kde.kwin.Scripting.unloadScript', nomScript], () => {
    gdbus([...kwin, '--object-path', '/Scripting', '--method', 'org.kde.kwin.Scripting.loadScript', script, nomScript], (sortie) => {
      const id = /-?\d+/.exec(sortie)?.[0];
      if (!id || id === '-1') return;
      gdbus([...kwin, '--object-path', `/Scripting/Script${id}`, '--method', 'org.kde.kwin.Script.run'], () => {
        gdbus([...kwin, '--object-path', '/Scripting', '--method', 'org.kde.kwin.Scripting.unloadScript', nomScript]);
      });
    });
  });
}

// --- Fond orange du bouton dans la barre des tâches (« demande l'attention ») : flashFrame d'Electron ne fait rien
// sous Wayland. KWin retire l'état tout seul quand la fenêtre est activée.
function demanderAttention() {
  scriptKWin('attention', `for (const w of workspace.windowList())
  if (w.desktopFileName === '${NOM}' && !w.active) w.demandsAttention = true;\n`);
}

// --- Premier plan : sous Wayland, restore() et focus() d'Electron laissent la fenêtre réduite (KWin ne rend
// pas la main à une application qui la demande sans jeton d'activation). La fenêtre principale est la première
// de l'application dans la liste de KWin, rangée par ordre de création : son titre change avec la page affichée.
function activerFenetre() {
  scriptKWin('activation', `for (const w of workspace.windowList())
  if (w.desktopFileName === '${NOM}') { w.minimized = false; workspace.activeWindow = w; break; }\n`);
}

// --- Bulle : signal com.canonical.Unity.LauncherEntry, que la barre des tâches de Plasma affiche.
// Fond orange en plus quand le nombre augmente (nouveau message) et que la fenêtre n'est pas au premier plan.
function majNonLus(n) {
  n = Math.max(0, Math.trunc(n) || 0);
  const hausse = Date.now() > finDemarrage && n > nonLus;
  if (n === nonLus) return;
  nonLus = n;
  log('non-lus :', n, hausse ? '(nouveau)' : '');
  if (hausse && fenetre && !fenetre.isFocused()) demanderAttention();
  const proprietes = n > 0 ? `{'count': <int64 ${n}>, 'count-visible': <true>}` : "{'count-visible': <false>}";
  gdbus(['emit', '--session', '--object-path', '/com/canonical/unity/launcherentry/1',
    '--signal', 'com.canonical.Unity.LauncherEntry.Update', `application://${NOM}.desktop`, proprietes]);
  majInfobulle();
}

// --- Infobulle de la zone de notification : statut Teams puis nombre de non-lus.
function majInfobulle() {
  if (!zone) return;
  const morceaux = ['Teams'];
  if (presence) morceaux.push(PRESENCES[presence].libelle);
  if (nonLus > 0) morceaux.push(`${nonLus} non lu${nonLus > 1 ? 's' : ''}`);
  zone.setToolTip(morceaux.join(' — '));
}

// --- Pastille de disponibilité : statut envoyé par preload.js, affiché sur l'icône de la zone de notification.
function majPresence(statut) {
  presence = Object.hasOwn(PRESENCES, statut) ? statut : null;
  log('présence :', presence);
  if (!zone) return;
  zone.setImage(presence ? PRESENCES[presence].icone : ICONE_ZONE);
  majInfobulle();
}

// --- Statut choisi à la main : la fonction ci-dessous est exécutée dans la page Teams. Elle ouvre le menu du profil,
// passe au sous-menu de statut et clique sur le statut demandé ; l'identifiant est le seul argument.
async function statutTeams(identifiant) {
  const attendre = (selecteur) => new Promise((resolve, reject) => {
    const fin = Date.now() + 60000;
    const chercher = () => {
      const el = document.querySelector(selecteur);
      if (el) resolve(el);
      else if (Date.now() > fin) reject(new Error(`introuvable : ${selecteur}`));
      else setTimeout(chercher, 300);
    };
    chercher();
  });
  const profil = await attendre('[data-tid="me-control-avatar-trigger"]');
  if (!document.querySelector('[data-tid="me-control-menu"]')) profil.click();
  (await attendre('[data-tid="set-presence-status-menu-item"]')).click();
  (await attendre(`[data-tid="me_control_presence_availability_${identifiant}"]`)).click();
  await new Promise((resolve) => setTimeout(resolve, 500));
  if (document.querySelector('[data-tid="me-control-menu"]')) document.querySelector('[data-tid="me-control-avatar-trigger"]').click();
  return 'statut envoyé';
}

function changerStatut(cle) {
  if (!fenetre || !Object.hasOwn(STATUTS_TEAMS, cle)) return;
  log('statut demandé :', cle);
  fenetre.webContents.executeJavaScript(`(${statutTeams})(${JSON.stringify(STATUTS_TEAMS[cle])})`)
    .then((resultat) => log(resultat))
    .catch((err) => console.error('[electron-teams] statut :', err.message));
}

// Argument --statut=<clé> (action du lanceur) : statut à appliquer, ou null.
function statutDemande(argv) {
  const argument = argv.find((a) => a.startsWith('--statut='));
  const cle = argument ? argument.slice('--statut='.length) : null;
  return Object.hasOwn(STATUTS_TEAMS, cle) ? cle : null;
}

// --- Taille et position de la fenêtre, retenues d'une session à l'autre.
function lireEtatFenetre() {
  try { return JSON.parse(fs.readFileSync(FICHIER_FENETRE, 'utf8')); } catch { return { width: 1400, height: 900 }; }
}
function enregistrerEtatFenetre() {
  if (!fenetre || fenetre.isMinimized()) return;
  const etat = { ...fenetre.getNormalBounds(), maximise: fenetre.isMaximized() };
  try { fs.writeFileSync(FICHIER_FENETRE, JSON.stringify(etat)); } catch { /* sans importance */ }
}

function afficher() {
  if (!fenetre) return;
  if (fenetre.isMinimized()) fenetre.restore();
  fenetre.show();
  fenetre.focus();
  activerFenetre();
}

function creerFenetre(masquee, url) {
  const etat = lireEtatFenetre();
  fenetre = new BrowserWindow({
    ...etat,
    show: false,
    title: 'Teams',
    icon: ICONE,
    autoHideMenuBar: true,
    backgroundColor: '#1b1b1b',
    webPreferences: {
      partition: PARTITION,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
      // Fenêtre réduite : ne pas ralentir la page, sinon sonneries et appels décrochent.
      backgroundThrottling: false,
    },
  });
  if (etat.maximise) fenetre.maximize();
  // Au démarrage de la session (--masquee) : fenêtre réduite, pour garder son bouton et sa bulle.
  fenetre.once('ready-to-show', () => {
    if (masquee) { fenetre.showInactive(); fenetre.minimize(); } else fenetre.show();
  });

  const wc = fenetre.webContents;
  // Mode debug : inspecteur détaché, pour repérer l'élément qui porte le statut dans l'en-tête de Teams.
  if (DEBUG) wc.openDevTools({ mode: 'detach' });

  // Nouvelles fenêtres : celles de Microsoft (connexion, conversation détachée) restent ici, le reste va dans le navigateur.
  wc.setWindowOpenHandler(({ url: cible, frameName }) => {
    if (frameName === FENETRE_FLOTTANTE && cible === 'about:blank') {
      log('fenêtre flottante');
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: 'Teams – réunion', icon: ICONE, autoHideMenuBar: true, alwaysOnTop: true, useContentSize: true,
          backgroundColor: '#1b1b1b',
        },
      };
    }
    if (cible === 'about:blank' || (estMicrosoft(cible) && !estSafeLinks(cible))) {
      log('fenêtre interne :', cible);
      derniereConnexion = Date.now();
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: ICONE } };
    }
    ouvrirDansNavigateur(cible);
    return { action: 'deny' };
  });

  // Fenêtre ouverte vide puis dirigée vers un lien externe (ou Safe Links) : le lien part dans le navigateur
  // et la fenêtre se referme.
  wc.on('did-create-window', (enfant) => {
    enfant.webContents.on('will-navigate', (e) => {
      const depart = enfant.webContents.getURL();
      if (!e.isMainFrame || (depart && depart !== 'about:blank')) return;
      if (estMicrosoft(e.url) && !estSafeLinks(e.url)) return;
      e.preventDefault();
      ouvrirDansNavigateur(e.url);
      enfant.close();
    });
  });

  // Compteur : Teams place le nombre de non-lus en tête du titre, « (3) Conversation | … ».
  wc.on('page-title-updated', (_e, titre) => {
    log('titre :', titre);
    // Premier écran de Teams (« Conversation | Microsoft Teams ») : point de départ du compteur.
    if (finDemarrage === Infinity && / \| Microsoft Teams$/.test(titre)) finDemarrage = Date.now() + DELAI_DEMARRAGE_MS;
    const m = /^\((\d+)\)/.exec(titre);
    majNonLus(m ? Number(m[1]) : 0);
  });
  wc.on('did-navigate', (_e, adresse) => log('page :', adresse));
  // Mode debug : avertissements et erreurs de la page, navigations bloquées ou détournées.
  if (DEBUG) {
    wc.on('console-message', (e) => {
      if (e.level === 'warning' || e.level === 'error') log(`console ${e.level} :`, e.message.slice(0, 500));
    });
    wc.on('will-navigate', (e) => log('navigation demandée :', e.url));
    wc.on('will-frame-navigate', (e) => { if (!e.isMainFrame) log('cadre :', e.url.slice(0, 200)); });
  }
  // Rechargement ou connexion : nouveau point de départ.
  wc.on('did-start-navigation', (d) => {
    if (!d.isMainFrame || d.isSameDocument) return;
    finDemarrage = Infinity;
    derniereConnexion = Date.now();
  });

  fenetre.on('close', (e) => {
    enregistrerEtatFenetre();
    if (quitter) return;
    // Réduire plutôt que cacher : le bouton de la barre des tâches (bulle, fond orange) reste visible.
    // Sauf en fin de session, où l'on quitte vraiment.
    e.preventDefault();
    finDeSession((oui) => {
      if (!oui) { if (fenetre && !fenetre.isDestroyed()) fenetre.minimize(); return; }
      log('fin de session : fermeture');
      quitterApplication();
    });
  });
  fenetre.on('resize', enregistrerEtatFenetre);
  fenetre.on('move', enregistrerEtatFenetre);

  wc.loadURL(url || URL_ACCUEIL);
}

// Fermeture des fenêtres puis sortie ; sortie forcée si une page retient sa fenêtre ou ne répond plus.
function quitterApplication() {
  log('quitter');
  quitter = true;
  setTimeout(() => app.exit(0), 5000);
  app.quit();
}

function creerZoneNotification() {
  zone = new Tray(ICONE_ZONE);
  zone.setToolTip('Teams');
  zone.setContextMenu(Menu.buildFromTemplate([
    { label: 'Afficher Teams', click: afficher },
    { label: 'Recharger', click: () => fenetre && fenetre.webContents.reload() },
    { label: 'Statut', submenu: Object.keys(STATUTS_TEAMS).map((cle) => ({
      label: PRESENCES[cle].libelle,
      icon: nativeImage.createFromPath(PRESENCES[cle].icone).resize({ width: 16 }),
      click: () => changerStatut(cle),
    })) },
    { type: 'separator' },
    { label: 'Quitter', click: quitterApplication },
  ]));
  zone.on('click', () => (fenetre && fenetre.isVisible() && !fenetre.isMinimized() && fenetre.isFocused() ? fenetre.minimize() : afficher()));
}

// --- Plus aucun écran (déconnexion du bureau à distance KRdp, dont la sortie virtuelle disparaît) : les fenêtres
// et l'icône de la zone de notification ne répondent plus correctement au retour de l'écran.
// Au retour du premier écran, toutes sont recréées (la fenêtre flottante de réunion est fermée) ;
// la session Microsoft est conservée (partition persistante).
const ecrans = new Set();
let ecranPerdu = false;
let reconstruction = null;
function reconstruire() {
  log('écran revenu : reconstruction de la fenêtre et de l\'icône');
  const anciennes = BrowserWindow.getAllWindows();
  const visible = fenetre && !fenetre.isDestroyed() && fenetre.isVisible() && !fenetre.isMinimized();
  if (zone) zone.destroy();
  creerZoneNotification();
  if (presence) zone.setImage(PRESENCES[presence].icone);
  majInfobulle();
  // Nouvelle fenêtre d'abord : sans aucune fenêtre ouverte, Electron quitte l'application.
  creerFenetre(!visible);
  for (const w of anciennes) { if (!w.isDestroyed()) w.destroy(); }
}
function surveillerEcrans() {
  for (const d of screen.getAllDisplays()) ecrans.add(d.id);
  log('écrans au démarrage :', [...ecrans].join(', '));
  screen.on('display-removed', (e, d) => {
    ecrans.delete(d.id);
    log('écran retiré :', d.id, 'restants :', ecrans.size);
    if (ecrans.size === 0) ecranPerdu = true;
  });
  screen.on('display-added', (e, d) => {
    ecrans.add(d.id);
    log('écran ajouté :', d.id);
    if (!ecranPerdu) return;
    ecranPerdu = false;
    clearTimeout(reconstruction);
    reconstruction = setTimeout(reconstruire, 2000);
  });
}

// --- Reconnexion impossible : quand MSAL n'a plus aucun compte en cache (no_account_error), « Se connecter » n'ouvre
// ni fenêtre ni redirection. Vider le stockage du site Teams le fait repartir sur une connexion complète.
function proposerReinitialisation() {
  if (reinitialisationProposee || !fenetre || fenetre.isDestroyed()) return;
  reinitialisationProposee = true;
  dialog.showMessageBox(fenetre, {
    type: 'question',
    title: 'Teams',
    message: 'Teams ne parvient pas à vous reconnecter.',
    detail: 'Réinitialiser la session Teams efface ses données locales puis recharge la page, '
      + 'qui vous redemandera de vous connecter.',
    buttons: ['Réinitialiser la session', 'Annuler'],
    defaultId: 0,
    cancelId: 1,
  }).then(({ response }) => {
    reinitialisationProposee = false;
    if (response !== 0 || !fenetre || fenetre.isDestroyed()) return;
    const wc = fenetre.webContents;
    const origine = new URL(wc.getURL() || URL_ACCUEIL).origin;
    log('réinitialisation de la session :', origine);
    wc.session.clearStorageData({ origin: origine, storages: STOCKAGES_TEAMS })
      .catch((err) => console.error('[electron-teams] réinitialisation :', err.message))
      .then(() => wc.loadURL(URL_ACCUEIL));
  });
}

// Clic sur « Se connecter » du bandeau d'authentification (preload.js) : sans fenêtre de connexion ni navigation
// dans le délai, la réinitialisation est proposée.
ipcMain.on('reconnexion-demandee', (e) => {
  if (!fenetre || e.sender !== fenetre.webContents) return;
  const clic = Date.now();
  log('reconnexion demandée');
  setTimeout(() => { if (derniereConnexion < clic) proposerReinitialisation(); }, DELAI_RECONNEXION_MS);
});

// Statut accepté de la seule fenêtre principale : une conversation détachée ou une réunion affiche les pastilles
// des autres participants, qui remplaceraient le statut de l'utilisateur.
ipcMain.on('presence', (e, statut) => { if (fenetre && e.sender === fenetre.webContents) majPresence(statut); });
// Clic sur une notification : Teams ouvre la conversation dans la page, la fenêtre passe au premier plan.
ipcMain.on('notification-cliquee', () => { log('notification cliquée'); afficher(); });
app.on('second-instance', (_e, argv) => {
  const statut = statutDemande(argv);
  if (statut) { changerStatut(statut); return; }
  const lien = lienTeams(argv);
  if (lien && fenetre) { log('lien reçu :', lien); fenetre.webContents.loadURL(lien); }
  afficher();
});
app.on('before-quit', () => { quitter = true; });
app.on('web-contents-created', (e, wc) => {
  wc.on('context-menu', (ev, p) => menuContextuel(wc, p));
  // « Quitter la page ? » de Teams (réunion ou message en cours) : ignoré quand l'application se ferme.
  wc.on('will-prevent-unload', (ev) => { if (quitter) ev.preventDefault(); });
});

app.whenReady().then(() => {
  const ses = session.fromPartition(PARTITION);
  ses.setUserAgent(app.userAgentFallback);
  ses.setSpellCheckerLanguages(['fr', 'en-US']);
  ses.setPermissionRequestHandler((wc, permission, rappel, details) => {
    const ok = PERMISSIONS.has(permission) && estMicrosoft(details.requestingUrl || wc.getURL());
    log('permission', permission, details.mediaTypes || '', ok ? 'accordée' : 'refusée');
    rappel(ok);
  });

  // Partage d'écran : sous Wayland avec WebRTCPipeWireCapturer, Chromium ouvre lui-même le sélecteur
  // de KDE (portail) sans passer par ici (constaté le 2026-10-19). Ce gestionnaire sert de secours :
  // getSources ouvre aussi le portail et renvoie la seule source choisie. Son système non partagé (preload.js).
  ses.setDisplayMediaRequestHandler((requete, rappel) => {
    if (!estMicrosoft(requete.securityOrigin || requete.frame?.url || '')) { rappel({}); return; }
    desktopCapturer.getSources({ types: ['screen', 'window'] })
      .then((sources) => {
        log('partage d\'écran :', sources.map((s) => s.name));
        rappel(sources.length ? { video: sources[0] } : {});
      })
      .catch((err) => { console.error('[electron-teams] partage d\'écran :', err.message); rappel({}); });
  });

  creerZoneNotification();
  creerFenetre(process.argv.includes('--masquee'), lienTeams(process.argv));
  const statut = statutDemande(process.argv);
  if (statut) fenetre.webContents.once('did-finish-load', () => changerStatut(statut));
  majNonLus(0);
  surveillerEcrans();
});
