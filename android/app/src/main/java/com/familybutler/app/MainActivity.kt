package com.familybutler.app

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Chat
import androidx.compose.material.icons.filled.People
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.SmartToy
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import com.familybutler.app.ui.ButlerScreen
import com.familybutler.app.ui.ChatScreen
import com.familybutler.app.ui.FamilyScreen
import com.familybutler.app.ui.SettingsScreen

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { FamilyButlerApp() }
    }
}

private data class Tab(val label: String, val icon: ImageVector)

/**
 * 定版导航：默认打开聊天页，底部四页依次为聊天、家人、AI管家、设置。
 * 服务与配置只在设置页的管理员区出现，日常界面不放配置功能。
 */
@Composable
fun FamilyButlerApp() {
    val tabs = listOf(
        Tab("聊天", Icons.Filled.Chat),
        Tab("家人", Icons.Filled.People),
        Tab("AI管家", Icons.Filled.SmartToy),
        Tab("设置", Icons.Filled.Settings)
    )
    // 默认停在聊天页（下标 0）
    var selected by remember { mutableIntStateOf(0) }

    MaterialTheme {
        Scaffold(
            bottomBar = {
                NavigationBar {
                    tabs.forEachIndexed { index, tab ->
                        NavigationBarItem(
                            selected = selected == index,
                            onClick = { selected = index },
                            icon = { Icon(tab.icon, contentDescription = tab.label) },
                            label = { Text(tab.label) }
                        )
                    }
                }
            }
        ) { padding ->
            val modifier = Modifier.padding(padding)
            when (selected) {
                0 -> ChatScreen(modifier)
                1 -> FamilyScreen(modifier)
                2 -> ButlerScreen(modifier)
                else -> SettingsScreen(modifier)
            }
        }
    }
}
