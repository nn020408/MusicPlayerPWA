// What's shown in Settings > Help > What's new (see ui/changelogView.js).
// User-facing language, not commit messages -- what changed for someone
// listening to music, not how. Newest first. Hand-maintained; add an entry
// here (and bump APP_VERSION in core/config.js) on any release worth telling
// the user about, skip ones that are purely internal.
export const CHANGELOG = [
  {
    version: "v219",
    items: [
      "Loading messages show the NubePlayer cloud, floating with its note swaying, instead of a plain spinning circle: when opening folders, loading lyrics, setting up the library, and on the start-up screen.",
    ],
  },
  {
    version: "v218",
    items: [
      "The Lyrics, Auto-scroll and Wrong lyrics buttons are smaller, all the same size, and fit on one line.",
      "Lyrics only switch to plain text when they were timed for a recording more than 10 seconds longer or shorter, so songs with just a longer ending keep their moving line.",
    ],
  },
  {
    version: "v217",
    items: [
      "Lyrics light up exactly when each line is sung, instead of up to half a second late, and catch up at once when you jump in the song.",
      "Moving the song slider (or holding Next/Previous) jumps the lyrics straight to the right line.",
      "Lyrics are kept on the phone: once a song's lyrics have been found, they open instantly, also with no signal.",
      "Once you've used lyrics, the next songs' lyrics are found ahead of time too.",
      "Songs with no lyrics answer much faster, and the app remembers them for a week instead of searching every time.",
      "Touching the lyrics to read ahead or back pauses auto-scroll for a few seconds after you let go.",
      "New Wrong lyrics button: hides the wrong lyrics for that song for good and looks for the right ones.",
      "Lyrics timed for a different recording of the song (more than 5 seconds longer or shorter) are shown as plain text instead of a moving line that drifts off.",
    ],
  },
  {
    version: "v216",
    items: [
      "No PC needed for artists: once the phone has read them, it saves the list to your OneDrive, so another phone gets them all at once.",
    ],
  },
  {
    version: "v215",
    items: [
      "Cleaner Settings: every option in Library, Backup, Help and Account now says what it does.",
      "Starting the library from zero is now far away from Rescan, so it isn't tapped by mistake.",
      "Account shows which Microsoft account you're signed in with.",
    ],
  },
  {
    version: "v214",
    items: [
      "New Settings > Downloads screen.",
      "Smart downloads: turn them on or off, and choose 2, 4 or 6 songs ahead. It's now 6 unless you change it.",
      "Download all covers: the phone gets every song's cover by itself while it's charging on Wi-Fi and no music is playing.",
    ],
  },
  {
    version: "v213",
    items: [
      "Skipping with no signal to a song that isn't downloaded: the current song keeps playing and the app says which song it's waiting for. That song starts as soon as signal is back.",
      "Fixed good songs sometimes being removed from the queue and library when the signal dropped while they were loading.",
      "Fixed the waiting song being jumped over if the current one ended, or if you pressed Next again, before signal came back.",
    ],
  },
  {
    version: "v212",
    items: [
      "Faster covers: they now come from inside the song itself instead of OneDrive's pictures, which often didn't load.",
      "Every cover is kept on the phone once it's been found, so it shows instantly from then on, even with no signal. The next 5 songs' covers are ready ahead of time.",
      "The next 5 songs are downloaded ahead instead of 2, and only once the song you're hearing has fully loaded, so it always comes first on a weak signal.",
      "Playlist pictures use the same saved covers.",
    ],
  },
  {
    version: "v211",
    items: [
      "New songs show up by themselves: the app asks OneDrive what changed when you open it or come back to it. Renamed, moved and deleted songs are picked up too.",
      "Calmer first setup: one short message and a thin line instead of scan counts, and you can start listening right away.",
      "The Artists list fills in by itself. Stop and Resume are now only in Settings > Library.",
    ],
  },
  {
    version: "v210",
    items: [
      "Sharper covers in the big player (OneDrive's large picture instead of the medium one).",
    ],
  },
  {
    version: "v209",
    items: [
      "Some songs list a cover in OneDrive that OneDrive can't actually show. The app now notices this ahead of time and shows the online cover instantly instead (in the app and on the notification).",
    ],
  },
  {
    version: "v208",
    items: [
      "Fixed covers no longer loading after the app had been open for many hours (OneDrive's picture links expire; the app now refreshes them).",
      "A cover that fails to load is tried again automatically.",
      "Songs without a cover in OneDrive now show the cover the app found (online or inside the file) on the notification and lock screen too, not just in the app.",
    ],
  },
  {
    version: "v207",
    items: [
      "The next two songs' covers and colors are downloaded ahead too, so they appear instantly when you skip, even with no signal.",
      "On repeat-one, nothing extra is downloaded (the same song just repeats).",
    ],
  },
  {
    version: "v206",
    items: [
      "Weak signal? The app now downloads the whole song you're playing plus the next two, so dead zones on the road don't stop the music. Songs already downloaded play even with no signal.",
      "Reopening the app shows the last song's cover and color right away.",
      "The mini player now sits right on the Home / Find / Library bar.",
      "Five colorful new themes: Windows, Windows Light, Ocean, Sunset and Forest, with Windows-style yellow folders and colored buttons.",
    ],
  },
  {
    version: "v205",
    items: [
      "The full player now takes on the same cover color as the mini player, so the two always match.",
    ],
  },
  {
    version: "v204",
    items: [
      "The mini player's background now takes on the color of the song's cover and fades to the next song's color as you skip.",
    ],
  },
  {
    version: "v203",
    items: [
      "New Amazon Music theme (Settings > Appearance): near-black with Amazon's bright cyan.",
      "Flat microphone icon for Artists in Find.",
    ],
  },
  {
    version: "v202",
    items: [
      "Flat icons everywhere: folders, songs, settings, playlist and artist screens, and the multi-select bar.",
      "The folder, playlist and song menus now open as the same bottom sheet as the player's ⋯ menu.",
      "New rounded search field in Find, and bolder screen titles.",
      "When a song is loading, the progress bar and times now start from 0:00 instead of showing the previous song's position.",
    ],
  },
  {
    version: "v201",
    items: [
      "Song titles too long to fit now scroll slowly in the player and mini player so you can read the whole name.",
      "The lyrics auto-scroll button now sits next to the Lyrics button while lyrics are open.",
    ],
  },
  {
    version: "v199",
    items: [
      "New bottom tab bar: Home (your folders, unchanged), Find (search) and Library (playlists).",
      "The Library shows your playlists as cards with covers, plus a Create playlist card.",
      "Flat icons in the top bar.",
      "Tapping Home while already on Home goes back to your top music folder.",
    ],
  },
  {
    version: "v198",
    items: [
      "New Amazon Music-style player: round play button, flat icons, a Lyrics button under the cover, title and heart side by side, and round buttons for the queue, add to playlist, equalizer and more.",
      "The mini player has new icons and a thin progress line.",
      "The file's quality (for example MP3 · 320 kbps) shows under the progress bar.",
      "Songs without a cover now all use the same placeholder color.",
    ],
  },
  {
    version: "v197",
    items: [
      "New ⋯ menu in the full player with Add to playlist, Equalizer, the song's audio quality, and Delete.",
      "Redesigned equalizer: presets as tabs, your own USER curve, and vertical sliders from -12 to +12 dB.",
      "New Add to playlist and Create playlist screens, with playlist covers.",
      "The notification and lock screen now show the song's cover picture.",
      "The full player now shows the time left on the right of the progress bar.",
    ],
  },
  {
    version: "v196",
    items: [
      "Fixed the equalizer silencing the music on Bluetooth speakers, earbuds and cars. The equalizer now works the same on every output, and your settings are kept.",
    ],
  },
  {
    version: "v195",
    items: [
      "New heart button in the full player: tap it to add the song to Favorites, tap again to remove it.",
    ],
  },
  {
    version: "v194",
    items: [
      "Swiping songs now looks the same as the buttons: the cover follows your finger and slides away, and a spinner on the cover shows the next song loading.",
      "Fixed the album art going black while a cover was still downloading; the colored placeholder now stays until the picture is ready.",
    ],
  },
  {
    version: "v193",
    items: [
      "New equalizer in the full player, next to the queue, lyrics and add buttons: presets plus a slider for each band. Your settings are remembered.",
    ],
  },
  {
    version: "v192",
    items: [
      "Fixed songs and folders staying highlighted in green after a quick tap or while scrolling.",
      "Tapping a row now shows a ripple where you touched, and a tapped song shows a spinner until it starts playing.",
    ],
  },
  {
    version: "v191",
    items: [
      "Themes simplified to three: Midnight, Dark (true black) and Daylight.",
    ],
  },
  {
    version: "v190",
    items: [
      "Fixed being asked to sign in again after a bad connection or a Microsoft outage. You now stay signed in unless Microsoft actually rejects the sign-in.",
      "Fixed an empty \"NubePlayer\" player with dead buttons staying in the notification shade after Android closed the app in the background.",
    ],
  },
  {
    version: "v189",
    items: [
      "The play button now shows a loading spinner while a song is still loading, in both the mini player and the full player.",
      "Opening a folder shows a loading indicator in the middle of the screen instead of a blank page.",
      "Each folder now shows how many folders and songs it contains at the end of the list.",
    ],
  },
  {
    version: "v188",
    items: [
      "Fixed the title and artist sometimes showing a different song than what was actually playing, on both the phone and the car's Bluetooth display.",
      "The car's Bluetooth display now matches the phone's artist name instead of sometimes falling back to \"Unknown Artist\".",
      "Fixed deleting the currently playing song doing nothing when repeat-one was on, instead of moving to the next song.",
      "A deliberate pause now stays paused through a brief Bluetooth disconnect/reconnect, instead of resuming on its own.",
      "Improved reliability of reading a song's real title/artist over a weak connection.",
    ],
  },
  {
    version: "v187",
    items: [
      "Fixed the Now Playing artist sometimes staying blank instead of showing \"Unknown Artist\" while the real tag was still loading.",
    ],
  },
  {
    version: "v186",
    items: [
      "The real artist and title now get read directly on the phone, so songs reached while your screen is off show the right info immediately instead of a placeholder.",
    ],
  },
  {
    version: "v185",
    items: [
      "Fixed the car's Bluetooth display sometimes freezing on an old artist name while the song title kept changing correctly.",
      "Reduced the white flash some phones showed when reopening the app from the background.",
    ],
  },
  {
    version: "v184",
    items: [
      "Song title/artist corrections now stick for the rest of a song's time in the queue, instead of reverting to a guess every time it comes up again with the screen off.",
      "Playback now tries to resume on its own after a brief Bluetooth drop, instead of staying paused until you unlock your phone.",
    ],
  },
  {
    version: "v183",
    items: [
      "Fixed the lyrics auto-scroll button not visibly changing color when toggled.",
      "Android Auto now shows Next/Previous buttons instead of 10-second skip buttons.",
    ],
  },
  {
    version: "v182",
    items: [
      "The app now shows its version briefly when it opens, so you can tell at a glance which build you're on.",
      "Lyrics now have a button to turn off auto-scroll, so you can read at your own pace without the screen jumping.",
      "Added this \"What's new\" screen, under Settings > Help.",
      "Fixed resumed songs briefly jumping back to the start before continuing where you left off.",
    ],
  },
  {
    version: "v181",
    items: ["Fixed the song title/artist sometimes showing the wrong info after the app sat in the background for a while — this was also showing up on the car's Bluetooth display."],
  },
  {
    version: "v180",
    items: ["Deleting a song now removes it from every list showing it, not just the one you deleted it from."],
  },
  {
    version: "v179",
    items: ["Deleting the song that's currently playing now skips to the next song, or stops cleanly if it was the only one queued."],
  },
  {
    version: "v178",
    items: ["Deleting a song now asks you to type a random confirmation code first, so an accidental tap (a phone in your pocket) can't delete anything."],
  },
  {
    version: "v171–v177",
    items: ["Fixed sign-in getting stuck in a failure loop, especially after skipping songs quickly — this was also the cause of repeated \"Connection trouble\" messages."],
  },
  {
    version: "v169",
    items: ["Fixed Next/Previous sometimes feeling slow or doing nothing.", "Fixed songs showing \"OneDrive\" instead of the real artist name."],
  },
  {
    version: "Earlier",
    items: ["Rebuilt playback to run fully natively, so Play/Pause/Next/Previous and auto-advance all keep working reliably with the screen off or the app in the background."],
  },
];
