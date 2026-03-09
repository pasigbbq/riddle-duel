package com.game.riddle

import android.media.MediaPlayer
import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import androidx.navigation.findNavController
import androidx.navigation.ui.AppBarConfiguration
import androidx.navigation.ui.navigateUp
import androidx.navigation.ui.setupActionBarWithNavController
import com.game.riddle.databinding.ActivityMainBinding

class MainActivity : AppCompatActivity() {

    private lateinit var appBarConfiguration: AppBarConfiguration
    private lateinit var binding: ActivityMainBinding
    private var bgmPlayer: MediaPlayer? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        setSupportActionBar(binding.toolbar)

        val navController = findNavController(R.id.nav_host_fragment_content_main)
        appBarConfiguration = AppBarConfiguration(navController.graph)
        setupActionBarWithNavController(navController, appBarConfiguration)
        binding.fab.hide()
        setupBackgroundMusic()
    }

    private fun setupBackgroundMusic() {
        if (bgmPlayer != null) return
        bgmPlayer = MediaPlayer.create(this, R.raw.bg_music)?.apply {
            isLooping = true
            setVolume(0.28f, 0.28f)
        }
    }

    override fun onStart() {
        super.onStart()
        if (bgmPlayer == null) {
            setupBackgroundMusic()
        }
        bgmPlayer?.start()
    }

    override fun onStop() {
        bgmPlayer?.pause()
        super.onStop()
    }

    override fun onDestroy() {
        bgmPlayer?.release()
        bgmPlayer = null
        super.onDestroy()
    }

    override fun onSupportNavigateUp(): Boolean {
        val navController = findNavController(R.id.nav_host_fragment_content_main)
        return navController.navigateUp(appBarConfiguration)
                || super.onSupportNavigateUp()
    }
}
