'use strict';
// PIC Health Check: the only names that can be chosen in the export / publish dialog.
const PIC_LIST = [
  'Cifta Raka Gumilar',
  'Fadjar Syamali',
  'Abdullah Khulaifi',
  'Dedy Trywan Putra Sitanggang',
  'Ridwan Saputra',
  'Ucup Supriatna',
  'Reza Muhammad',
  'I Kadek Dio Persada',
  'Auliya Tristan',
  'Andriyanto',
  'Donny Fahreza',
  'Muhammad Alfi Alamsyah',
  'Rayhan Muhammad',
  'Khoirunnisa Hanifah',
  'Necia Gloria Amanda Sitohang',
  'Aulia Pradina',
];

const findPic = (name) => PIC_LIST.find((p) => p.toLowerCase() === String(name || '').trim().toLowerCase()) || null;

module.exports = { PIC_LIST, findPic };
